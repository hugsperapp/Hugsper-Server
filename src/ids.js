import { randomBytes, randomUUID } from "node:crypto";

export function id() {
  return randomUUID();
}

export function token() {
  return randomBytes(32).toString("hex");
}

export function inviteCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(6);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}
