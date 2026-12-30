import { X509Certificate, verify } from "node:crypto";

/** SHA-256 of "Apple Root CA - G3" (https://www.apple.com/certificateauthority/). Whatever the App Store signs leads up to it. */
export const APPLE_ROOTS = ["63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79"];

// Apple marks what each of its certificates is for. Without these marks, any other certificate from Apple would do.
const SIGNS_PURCHASES = Buffer.from("060a2a864886f76364060b01", "hex"); // 1.2.840.113635.100.6.11.1
const IS_INTERMEDIATE = Buffer.from("060a2a864886f76364060201", "hex"); // 1.2.840.113635.100.6.2.1
const DAY = 24 * 60 * 60 * 1000;

const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

/**
 * Reads what the App Store signed: a purchase, its renewal, or a notification. It throws unless Apple signed exactly this.
 * Nothing is asked over the network, so a certificate that Apple withdrew is not noticed before its chain changes.
 */
export function readSigned(signed, { roots = APPLE_ROOTS, now = Date.now() } = {}) {
  const parts = typeof signed === "string" ? signed.split(".") : [];
  if (parts.length !== 3) throw new Error("This is not signed.");
  const header = decode(parts[0]);
  if (header.alg !== "ES256" || !Array.isArray(header.x5c) || header.x5c.length !== 3) throw new Error("The signature has an unknown form.");
  const [leaf, middle, root] = header.x5c.map((text) => new X509Certificate(Buffer.from(String(text), "base64")));
  if (!roots.includes(root.fingerprint256)) throw new Error("The certificates do not lead to Apple.");
  const isChain = middle.ca && root.ca && leaf.checkIssued(middle) && middle.checkIssued(root)
    && leaf.verify(middle.publicKey) && middle.verify(root.publicKey) && root.verify(root.publicKey);
  if (!isChain) throw new Error("The certificates do not belong together.");
  if (!leaf.raw.includes(SIGNS_PURCHASES) || !middle.raw.includes(IS_INTERMEDIATE)) throw new Error("These certificates are not for purchases.");
  const genuine = verify("SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), { key: leaf.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(parts[2], "base64url"));
  if (!genuine) throw new Error("The signature is wrong.");

  const content = decode(parts[1]);
  const at = Number(content.signedDate);
  // An old purchase stays genuine after its certificate has run out, so the day it was signed counts.
  if (!(at > 0) || at > now + DAY) throw new Error("The date of the signature is wrong.");
  for (const certificate of [leaf, middle, root]) {
    if (at < Date.parse(certificate.validFrom) || at > Date.parse(certificate.validTo)) throw new Error("A certificate was not valid at that time.");
  }
  return content;
}
