import { createHash, generateKeyPairSync, randomUUID, sign, X509Certificate } from "node:crypto";

/** An App Store for tests: it makes certificates with Apple's marks, and signs purchases with them. */

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts), size = body.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};
const seq = (...parts) => der(0x30, ...parts);
const oid = (text) => {
  const [a, b, ...rest] = text.split(".").map(Number), bytes = [a * 40 + b];
  for (const value of rest) {
    const part = [value & 127];
    for (let left = Math.floor(value / 128); left; left = Math.floor(left / 128)) part.unshift((left & 127) | 128);
    bytes.push(...part);
  }
  return der(0x06, Buffer.from(bytes));
};
const name = (text) => seq(der(0x31, seq(oid("2.5.4.3"), der(0x0c, Buffer.from(text)))));
const time = (at) => der(0x18, Buffer.from(`${new Date(at).toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`));
const ES256 = seq(oid("1.2.840.10045.4.3.2"));
const YEAR = 365 * 24 * 60 * 60 * 1000;

function certificate({ subject, issuer, key, by, ca, mark, from = Date.now() - YEAR, to = Date.now() + YEAR }) {
  const extensions = [];
  if (ca) extensions.push(seq(oid("2.5.29.19"), der(0x01, Buffer.from([255])), der(0x04, seq(der(0x01, Buffer.from([255]))))));
  if (mark) extensions.push(seq(oid(mark), der(0x04, der(0x05))));
  const content = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1, ...createHash("sha1").update(subject).digest().subarray(0, 8)])), ES256,
    name(issuer), seq(time(from), time(to)), name(subject), key.publicKey.export({ type: "spki", format: "der" }),
    ...(extensions.length ? [der(0xa3, seq(...extensions))] : []),
  );
  return seq(content, ES256, der(0x03, Buffer.from([0]), sign("SHA256", content, by.privateKey)));
}

const newKey = () => generateKeyPairSync("ec", { namedCurve: "P-256" });

export function createStore({ leafMark = "1.2.840.113635.100.6.11.1", middleMark = "1.2.840.113635.100.6.2.1", middleCa = true } = {}) {
  const [root, middle, leaf] = [newKey(), newKey(), newKey()];
  const chain = [
    certificate({ subject: "Leaf", issuer: "Middle", key: leaf, by: middle, mark: leafMark }),
    certificate({ subject: "Middle", issuer: "Root", key: middle, by: root, ca: middleCa, mark: middleMark }),
    certificate({ subject: "Root", issuer: "Root", key: root, by: root, ca: true }),
  ];
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed = (content, { header = {} } = {}) => {
    const text = `${encode({ alg: "ES256", x5c: chain.map((one) => one.toString("base64")), ...header })}.${encode(content)}`;
    return `${text}.${sign("SHA256", Buffer.from(text), { key: leaf.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
  };
  /** A subscription as the App Store describes it. */
  const purchase = (changes = {}) => ({
    originalTransactionId: "1000", transactionId: "1000", bundleId: "app.hugsper.phone", productId: "app.hugsper.hosting.month", type: "Auto-Renewable Subscription",
    environment: "Production", purchaseDate: Date.now() - 1_000, expiresDate: Date.now() + 30 * 24 * 60 * 60 * 1000, signedDate: Date.now(), ...changes,
  });
  const renewal = (changes = {}) => ({ originalTransactionId: "1000", environment: "Production", autoRenewStatus: 1, signedDate: Date.now(), ...changes });
  const notification = (type, bought, renewed) => signed({
    notificationType: type, notificationUUID: randomUUID(), version: "2.0", signedDate: Date.now(),
    data: { bundleId: "app.hugsper.phone", environment: bought?.environment, signedTransactionInfo: bought && signed(bought), signedRenewalInfo: renewed && signed(renewed) },
  });
  return { roots: [new X509Certificate(chain[2]).fingerprint256], chain, signed, purchase, renewal, notification };
}
