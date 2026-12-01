import { describe, expect, it, vi } from "vitest";
import { parseClientRevision, parseWaVersion, resolveWaVersion } from "../wa-version.js";

const fallback = vi.fn().mockResolvedValue({ version: [2, 3000, 1] });
const okFetch = (body: string) =>
  vi
    .fn()
    .mockResolvedValue({ ok: true, text: () => Promise.resolve(body) }) as unknown as typeof fetch;

describe("parseWaVersion", () => {
  it("reads a dotted version", () => {
    expect(parseWaVersion("2.3000.1056616254")).toEqual([2, 3000, 1056616254]);
  });
  it("rejects malformed values", () => {
    expect(parseWaVersion("2.3000")).toBeNull();
    expect(parseWaVersion("2.x.3")).toBeNull();
    expect(parseWaVersion(undefined)).toBeNull();
  });
});

describe("parseClientRevision", () => {
  it("finds the escaped key in sw.js", () => {
    expect(parseClientRevision('..."client_revision\\":1056616254,...')).toBe(1056616254);
  });
  it("finds the plain key", () => {
    expect(parseClientRevision('{"client_revision":42}')).toBe(42);
  });
  it("returns null when absent", () => {
    expect(parseClientRevision("nothing here")).toBeNull();
  });
});

describe("resolveWaVersion", () => {
  it("prefers WA_VERSION", async () => {
    const fetchFn = okFetch('"client_revision":5');
    const r = await resolveWaVersion({ env: { WA_VERSION: "2.3000.9" }, fetchFn, fallback });
    expect(r).toEqual({ version: [2, 3000, 9], source: "env" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("uses the live revision from WhatsApp Web", async () => {
    const r = await resolveWaVersion({
      env: {},
      fetchFn: okFetch('"client_revision":77'),
      fallback,
    });
    expect(r).toEqual({ version: [2, 3000, 77], source: "live" });
  });

  it("ignores a malformed WA_VERSION", async () => {
    const r = await resolveWaVersion({
      env: { WA_VERSION: "latest" },
      fetchFn: okFetch('"client_revision":77'),
      fallback,
    });
    expect(r.source).toBe("live");
  });

  it("falls back when the fetch fails", async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error("offline")) as unknown as typeof fetch;
    const warn = vi.fn();
    const r = await resolveWaVersion({ env: {}, fetchFn, fallback, warn });
    expect(r).toEqual({ version: [2, 3000, 1], source: "fallback" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("offline"));
  });

  it("falls back when the page has no revision", async () => {
    const r = await resolveWaVersion({ env: {}, fetchFn: okFetch("<html/>"), fallback });
    expect(r.source).toBe("fallback");
  });

  it("falls back on a non-OK response", async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: false }) as unknown as typeof fetch;
    const r = await resolveWaVersion({ env: {}, fetchFn, fallback });
    expect(r.source).toBe("fallback");
  });
});
