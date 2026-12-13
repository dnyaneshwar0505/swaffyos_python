import "server-only";
import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";
import { renderToBuffer } from "@react-pdf/renderer";
import { ensureQuotationPdfFontsRegistered } from "@/lib/quotations/pdf/fonts";
import { QuotationPdfDocument } from "@/lib/quotations/pdf/QuotationPdfDocument";
import type { OfficialQuotationPdfSnapshot } from "@/lib/quotations/pdf/snapshot";

export const MAX_LOGO_BYTES = 512 * 1024;
export const LOGO_FETCH_TIMEOUT_MS = 3000;
const ALLOWED_LOGO_MIME_TYPES = new Set(["image/png", "image/jpeg"]);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR = Buffer.from("IHDR", "ascii");

export interface ResolvedIpRecord {
  address: string;
  family: 4 | 6;
}

export interface SafeLogoFetchDeps {
  lookupAll?: (hostname: string) => Promise<ResolvedIpRecord[]>;
  requestHttps?: typeof https.request;
}

function isPublicIpv4(ip: string): boolean {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!parts) return false;

  const a = Number(parts[1]);
  const b = Number(parts[2]);
  const c = Number(parts[3]);
  const d = Number(parts[4]);

  if (
    a < 0 || a > 255 ||
    b < 0 || b > 255 ||
    c < 0 || c > 255 ||
    d < 0 || d > 255
  ) {
    return false;
  }

  if (a === 0) return false; // 0.0.0.0/8 ("this" network / unspecified)
  if (a === 10) return false; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return false; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 (6to4 relay)
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved & broadcast

  return true;
}

function parseIpv6Hextets(ip: string): number[] | null {
  if (!ip || ip.includes("%")) return null;

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1 || !net.isIPv4(tok)) {
          return null;
        }
        const octets = tok.split(".").map(Number);
        out.push(((octets[0]! << 8) | octets[1]!) >>> 0);
        out.push(((octets[2]! << 8) | octets[3]!) >>> 0);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) {
          return null;
        }
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const full = parseSegment(doubleColonParts[0]!);
    return full && full.length === 8 ? full : null;
  }

  const head = parseSegment(doubleColonParts[0]!);
  const tail = parseSegment(doubleColonParts[1]!);
  if (!head || !tail) return null;

  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;

  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

function isPublicIpv6(ip: string): boolean {
  const h = parseIpv6Hextets(ip);
  if (!h) return false;

  // Must fall strictly inside Global Unicast space `2000::/3`.
  // Rejects `::` (0000::/16), `::1`, `::/96` IPv4-compatible, `::ffff:0:0/96`
  // IPv4-mapped, `::ffff:0:0:0/96` IPv4-translated, NAT64 `64:ff9b::/96`,
  // discard `100::/64`, ULA `fc00::/7`, link-local `fe80::/10`,
  // site-local `fec0::/10`, and multicast `ff00::/8`.
  if ((h[0]! & 0xe000) !== 0x2000) {
    return false;
  }

  // Reject transition, benchmarking, ORCHID, and documentation prefixes in `2000::/3`:
  // - 2001::/32 (Teredo)
  // - 2001:2::/48 (Benchmarking)
  // - 2001:10::/28 & 2001:20::/28 (ORCHID / ORCHIDv2)
  // - 2001:db8::/32 (Documentation)
  // - 2002::/16 (6to4 IPv4 transition)
  if (h[0] === 0x2002) {
    return false;
  }
  if (h[0] === 0x2001) {
    if (h[1] === 0x0000) return false;
    if (h[1] === 0x0002 && h[2] === 0x0000) return false;
    if ((h[1]! & 0xfff0) === 0x0010 || (h[1]! & 0xfff0) === 0x0020) return false;
    if (h[1] === 0x0db8) return false;
  }

  return true;
}

export function isPublicIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, "");
  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    return isPublicIpv4(cleaned);
  }
  if (ipVersion === 6) {
    return isPublicIpv6(cleaned);
  }
  return false;
}

export function isBlockedPrivateHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !lower ||
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".arpa")
  ) {
    return true;
  }

  if (net.isIP(lower) !== 0) {
    return !isPublicIpAddress(lower);
  }

  // Reject single-label unqualified internal hostnames
  if (!lower.includes(".")) {
    return true;
  }

  return false;
}

function detectValidatedImageMime(buffer: Buffer): "image/png" | "image/jpeg" | null {
  if (
    buffer.byteLength >= 45 &&
    buffer.subarray(0, 8).equals(PNG_MAGIC) &&
    buffer.subarray(12, 16).equals(PNG_IHDR) &&
    buffer.subarray(buffer.byteLength - 8, buffer.byteLength - 4).toString("ascii") ===
      "IEND"
  ) {
    return "image/png";
  }

  if (
    buffer.byteLength >= 16 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff &&
    buffer[buffer.byteLength - 2] === 0xff &&
    buffer[buffer.byteLength - 1] === 0xd9
  ) {
    return "image/jpeg";
  }

  return null;
}

async function defaultLookupAll(hostname: string): Promise<ResolvedIpRecord[]> {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records
    .filter((r) => r.family === 4 || r.family === 6)
    .map((r) => ({
      address: r.address,
      family: r.family as 4 | 6,
    }));
}

async function resolveAndValidateTargetIp(
  hostname: string,
  lookupAll: (hostname: string) => Promise<ResolvedIpRecord[]>,
  signal: AbortSignal
): Promise<ResolvedIpRecord | null> {
  if (isBlockedPrivateHostname(hostname)) {
    return null;
  }

  const literalFamily = net.isIP(hostname);
  if (literalFamily === 4 || literalFamily === 6) {
    return isPublicIpAddress(hostname)
      ? { address: hostname, family: literalFamily }
      : null;
  }

  let abortHandler: (() => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(new Error("DNS lookup aborted."));
      return;
    }
    abortHandler = () => reject(new Error("DNS lookup aborted."));
    signal.addEventListener("abort", abortHandler, { once: true });
  });

  try {
    const records = await Promise.race([lookupAll(hostname), abortPromise]);
    if (!Array.isArray(records) || records.length === 0) {
      return null;
    }

    // Fail closed if ANY resolved A/AAAA address is non-public (prevents split/mixed DNS bypasses).
    for (const rec of records) {
      if (
        (rec.family !== 4 && rec.family !== 6) ||
        !isPublicIpAddress(rec.address)
      ) {
        return null;
      }
    }

    return records[0] ?? null;
  } catch {
    return null;
  } finally {
    if (abortHandler) {
      signal.removeEventListener("abort", abortHandler);
    }
  }
}

/**
 * Safely resolves an optional external HTTPS logo into a bounded PNG/JPEG data
 * URI while rejecting non-HTTPS URLs, credentials, redirects, DNS/IPv4/IPv6
 * private or transition destinations, DNS rebinding via IP pinning, oversized
 * streams (>512 KB), and spoofed non-PNG/JPEG payloads. Never throws so an
 * unsafe or unreachable logo fails closed without blocking PDF output.
 */
export async function resolveSafePdfLogoSource(
  logoUrl: string | null | undefined,
  deps: SafeLogoFetchDeps = {}
): Promise<string | null> {
  if (!logoUrl) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(logoUrl);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    (parsed.port !== "" && parsed.port !== "443")
  ) {
    return null;
  }

  const hostname = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) {
    return null;
  }

  const lookupAll = deps.lookupAll ?? defaultLookupAll;
  const requestHttps = deps.requestHttps ?? https.request;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOGO_FETCH_TIMEOUT_MS);

  try {
    const pinnedTarget = await resolveAndValidateTargetIp(
      hostname,
      lookupAll,
      controller.signal
    );
    if (!pinnedTarget) {
      return null;
    }

    const buffer = await new Promise<Buffer | null>((resolve) => {
      let settled = false;
      const finish = (val: Buffer | null) => {
        if (settled) return;
        settled = true;
        controller.signal.removeEventListener("abort", onAbort);
        resolve(val);
      };

      const req = requestHttps(
        {
          protocol: "https:",
          hostname,
          port: 443,
          path: `${parsed.pathname}${parsed.search}`,
          method: "GET",
          servername: hostname,
          rejectUnauthorized: true,
          agent: false,
          signal: controller.signal,
          headers: {
            Host: parsed.host,
            Accept: "image/png, image/jpeg",
          },
          // Pin the socket strictly to the pre-validated IP address without re-resolving DNS.
          lookup: ((
            _reqHost: string,
            opts: { all?: boolean } | number | undefined,
            cb: (
              err: Error | null,
              addressOrAddresses: string | Array<{ address: string; family: number }>,
              family?: number
            ) => void
          ) => {
            if (typeof opts === "object" && opts !== null && opts.all) {
              cb(null, [{ address: pinnedTarget.address, family: pinnedTarget.family }]);
              return;
            }
            cb(null, pinnedTarget.address, pinnedTarget.family);
          }) as never,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          // Reject redirects (3xx) and all non-200 responses fail-closed.
          if (status !== 200) {
            res.resume();
            res.destroy();
            finish(null);
            return;
          }

          const rawContentType = Array.isArray(res.headers["content-type"])
            ? res.headers["content-type"][0]
            : res.headers["content-type"];
          const contentTypeHeader =
            rawContentType?.split(";")[0]?.trim().toLowerCase() ?? "";
          if (!ALLOWED_LOGO_MIME_TYPES.has(contentTypeHeader)) {
            res.resume();
            res.destroy();
            finish(null);
            return;
          }

          const rawLength = Array.isArray(res.headers["content-length"])
            ? res.headers["content-length"][0]
            : res.headers["content-length"];
          if (rawLength !== undefined) {
            const declaredLength = Number(rawLength);
            if (
              !Number.isFinite(declaredLength) ||
              declaredLength <= 0 ||
              declaredLength > MAX_LOGO_BYTES
            ) {
              res.resume();
              res.destroy();
              finish(null);
              return;
            }
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on("data", (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.byteLength;
            if (totalBytes > MAX_LOGO_BYTES) {
              req.destroy();
              res.destroy();
              finish(null);
              return;
            }
            chunks.push(buf);
          });

          res.on("end", () => {
            if (settled) return;
            if (totalBytes === 0 || totalBytes > MAX_LOGO_BYTES) {
              finish(null);
              return;
            }
            const assembled = Buffer.concat(chunks, totalBytes);
            const verifiedMime = detectValidatedImageMime(assembled);
            if (!verifiedMime || verifiedMime !== contentTypeHeader) {
              finish(null);
              return;
            }
            finish(assembled);
          });

          res.on("error", () => finish(null));
          res.on("aborted", () => finish(null));
        }
      );

      const onAbort = () => {
        req.destroy();
        finish(null);
      };

      if (controller.signal.aborted) {
        onAbort();
        return;
      }
      controller.signal.addEventListener("abort", onAbort, { once: true });

      req.on("socket", (socket) => {
        socket.on("connect", () => {
          if (socket.remoteAddress && !isPublicIpAddress(socket.remoteAddress)) {
            req.destroy();
            finish(null);
          }
        });
      });

      req.on("error", () => finish(null));
      req.end();
    });

    if (!buffer) {
      return null;
    }

    const mime = detectValidatedImageMime(buffer);
    if (!mime) {
      return null;
    }

    return `data:${mime};base64,${buffer.toString("base64")}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function renderOfficialQuotationPdfBuffer(
  snapshot: OfficialQuotationPdfSnapshot,
  options: { resolveRemoteLogo?: boolean; preloadedLogoDataUri?: string | null } = {}
): Promise<Buffer> {
  ensureQuotationPdfFontsRegistered();

  const logoDataUri =
    options.preloadedLogoDataUri !== undefined
      ? options.preloadedLogoDataUri
      : options.resolveRemoteLogo
        ? await resolveSafePdfLogoSource(snapshot.company.logoUrl)
        : null;

  const buffer = await renderToBuffer(
    <QuotationPdfDocument snapshot={snapshot} logoDataUri={logoDataUri} />
  );

  if (
    !Buffer.isBuffer(buffer) ||
    buffer.byteLength < 100 ||
    buffer.subarray(0, 5).toString("ascii") !== "%PDF-" ||
    !buffer.toString("latin1").includes("%%EOF")
  ) {
    throw new Error("Generated PDF output failed integrity verification.");
  }

  return buffer;
}
