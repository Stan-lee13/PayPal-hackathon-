/**
 * A signer that lives somewhere else.
 *
 * The deployment runs a signing service (a hardware-wallet bridge, an HSM, a reviewed policy signer). This
 * repository never holds the key: it posts the exact bytes to that service and records what came back. The
 * service is reached only through `policyGatedSigner`, so it cannot be asked to sign a payment that this gateway
 * has not verified and claimed first.
 *
 * A response that is not a signature is an error, not a maybe. An empty signature, a missing scheme or a body
 * that does not parse throws, and the caller releases the claim.
 */
import { policyGatedSigner, type PolicyGatedSigner, type SigningGate } from "./authorization";
import type { SignerRequest } from "./signer";

export type RawSignResult = { signature: string; scheme: string; publicKey: string | null };

/** The exact body posted to the signing service. It is the same object a human is shown, not a re-encoding. */
export type RemoteSignBody = {
  domain: string;
  payload: unknown;
  summary: SignerRequest["summary"];
};

/**
 * POST the request to a signing service and require a signature back.
 *
 * The service must be the only party that knows the key, and it is given no way to choose what to sign: the body
 * is built here from the request, which the policy gate has already checked against the recorded payment.
 */
export function httpRawSigner(url: string, fetchImpl: typeof fetch = fetch, timeoutMs = 15_000): (request: SignerRequest) => Promise<RawSignResult> {
  const endpoint = url.replace(/\/+$/, "");
  return async (request) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      const body: RemoteSignBody = { domain: request.domain, payload: request.payload, summary: request.summary };
      res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e) {
      throw new Error(`the signing service could not be reached: ${e instanceof Error ? e.message : "unknown error"}`);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new Error(`the signing service answered HTTP ${res.status} and signed nothing`);
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      throw new Error("the signing service answered with a body that is not JSON");
    }
    const out = parsed as Partial<RawSignResult> | null;
    if (!out || typeof out.signature !== "string" || !out.signature.trim()) throw new Error("the signing service returned no signature");
    if (typeof out.scheme !== "string" || !out.scheme.trim()) throw new Error("the signing service returned a signature with no scheme");
    return {
      signature: out.signature,
      scheme: out.scheme,
      publicKey: typeof out.publicKey === "string" && out.publicKey ? out.publicKey : null,
    };
  };
}

/**
 * Wrap a remote signing service in the policy gate. This is the only way a configured signer may sign.
 *
 * `gate` is required. Without it there is nothing to check against, and a signer that signs whatever it is given
 * is a wallet outside Envelope's limits.
 */
export function remoteSigner(input: { id?: string; url: string; gate: SigningGate; fetchImpl?: typeof fetch; now?: () => Date; timeoutMs?: number }): PolicyGatedSigner {
  return policyGatedSigner({
    id: input.id ?? "remote",
    raw: httpRawSigner(input.url, input.fetchImpl ?? fetch, input.timeoutMs),
    gate: input.gate,
    now: input.now,
  });
}
