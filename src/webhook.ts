/** HTTP header carrying Supergreen's HMAC-SHA256 webhook signature. */
export const SUPERGREEN_SIGNATURE_HEADER = "x-supergreen-signature";

const encoder = new TextEncoder();

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const normalizeSignature = (signature: string): string =>
  signature.startsWith("sha256=")
    ? signature.slice("sha256=".length)
    : signature;

const constantTimeEquals = (left: string, right: string): boolean => {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
};

const importHmacKey = (secretToken: string): Promise<CryptoKey> =>
  crypto.subtle.importKey(
    "raw",
    encoder.encode(secretToken),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

/** Compute the `sha256=<hex>` HMAC-SHA256 signature for a Supergreen webhook payload. */
export const signSupergreenWebhook = async (
  secretToken: string,
  payload: string,
): Promise<string> => {
  const key = await importHmacKey(secretToken);
  const signatureBytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(payload)),
  );
  return `sha256=${toHex(signatureBytes)}`;
};

/** Verify an incoming `x-supergreen-signature` header in constant time. */
export const verifySupergreenWebhookSignature = async (params: {
  secretToken: string;
  payload: string;
  signature: string | null | undefined;
}): Promise<boolean> => {
  if (!params.signature || !params.secretToken) {
    return false;
  }
  const expected = normalizeSignature(
    await signSupergreenWebhook(params.secretToken, params.payload),
  );
  const actual = normalizeSignature(params.signature.trim());
  return constantTimeEquals(expected, actual);
};
