import { describe, expect, it } from "vitest";
import { FetchPageError, fetchPage } from "../../src/fetcher/fetch-page";

/*
 * 記事のページの取得の、PDF の応答の上限（docs/decisions/content.md の 27）。PDF と分かったら、時間の上限を、
 * 取りにいき始めたときから数えた PDF の上限に替える。上限は小さくして確かめる。
 */

/** ヘッダーはすぐ返し、本文を delayMs 待ってから送る。中断されたら本文を失敗させる */
function slowBody(contentType: string, delayMs: number) {
  return async (_: string | URL | Request, init?: RequestInit) => {
    const signal = init?.signal ?? undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        clearTimeout(timer);
      },
      start(controller) {
        timer = setTimeout(() => {
          controller.enqueue(new TextEncoder().encode("%PDF-1.7 body"));
          controller.close();
        }, delayMs);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          controller.error(signal.reason);
        });
      },
    });
    return new Response(body, { headers: { "content-type": contentType } });
  };
}

const url = "https://pdf.example.com/report.pdf";

describe("PDF の応答の時間の上限", () => {
  it("PDF の応答は、ページの上限を過ぎても、PDF の上限までは読む", async () => {
    const page = await fetchPage(url, {
      fetch: slowBody("application/pdf", 150) as typeof fetch,
      timeoutMs: 50,
      pdf: { maxBytes: 1024, timeoutMs: 1000 },
    });
    expect(page.pdf).toBe(true);
    expect(new TextDecoder().decode(page.bytes)).toBe("%PDF-1.7 body");
  });

  it("PDF の上限を過ぎたら打ち切る", async () => {
    await expect(
      fetchPage(url, {
        fetch: slowBody("application/pdf", 300) as typeof fetch,
        timeoutMs: 50,
        pdf: { maxBytes: 1024, timeoutMs: 100 },
      }),
    ).rejects.toMatchObject({ code: "timeout" });
  });

  it("HTML の応答は、PDF の上限を渡しても、ページの上限で打ち切る", async () => {
    const error = await fetchPage(url, {
      fetch: slowBody("text/html", 150) as typeof fetch,
      timeoutMs: 50,
      pdf: { maxBytes: 1024, timeoutMs: 1000 },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FetchPageError);
    expect(error).toMatchObject({ code: "timeout" });
  });

  it("PDF の上限を渡さなければ、PDF の応答は受けない（not_html）", async () => {
    await expect(
      fetchPage(url, {
        fetch: slowBody("application/pdf", 0) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "not_html" });
  });

  it("PDF の大きさの上限ちょうどは読み、超えたら too_large", async () => {
    const respond = (size: number) => async () =>
      new Response(new Uint8Array(size), { headers: { "content-type": "application/pdf" } });
    const exact = await fetchPage(url, {
      fetch: respond(64) as typeof fetch,
      pdf: { maxBytes: 64, timeoutMs: 1000 },
    });
    expect(exact.bytes.byteLength).toBe(64);
    await expect(
      fetchPage(url, {
        fetch: respond(65) as typeof fetch,
        pdf: { maxBytes: 64, timeoutMs: 1000 },
      }),
    ).rejects.toMatchObject({ code: "too_large" });
  });

  it("PDF と分かったら、本文を読む前に beforeRead を呼び、false なら本文を読まずに pdf_limit にする", async () => {
    let pulled = false;
    const respond = async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulled = true;
              controller.enqueue(new TextEncoder().encode("%PDF-1.7"));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "content-type": "application/pdf" } },
      );
    await expect(
      fetchPage(url, {
        fetch: respond as typeof fetch,
        pdf: { maxBytes: 1024, timeoutMs: 1000, beforeRead: async () => false },
      }),
    ).rejects.toMatchObject({ code: "pdf_limit" });
    expect(pulled).toBe(false);
  });

  it("beforeRead で確保したあとに時間切れになっても、確保は呼んだまま（取り消さない）", async () => {
    let reserved = 0;
    await expect(
      fetchPage(url, {
        fetch: slowBody("application/pdf", 300) as typeof fetch,
        timeoutMs: 50,
        pdf: {
          maxBytes: 1024,
          timeoutMs: 100,
          beforeRead: async () => {
            reserved++;
            return true;
          },
        },
      }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(reserved).toBe(1);
  });

  it("beforeRead が投げた例外（DB の失敗）は、本文を閉じてから、取得の失敗に変えずにそのまま投げる", async () => {
    const failure = new Error("database is locked");
    let cancelled = false;
    const error = await fetchPage(url, {
      fetch: (async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "content-type": "application/pdf" } },
        )) as typeof fetch,
      pdf: {
        maxBytes: 1024,
        timeoutMs: 1000,
        beforeRead: async () => {
          throw failure;
        },
      },
    }).catch((e: unknown) => e);
    expect(error).toBe(failure);
    expect(cancelled).toBe(true);
  });
});
