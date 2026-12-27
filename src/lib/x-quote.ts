// A preview, membership change, local placeholder or extra attachment is
// never a native message that X can quote.
export function xQuoteId(externalKey?: string | null): string | undefined {
  return /^x:([1-9]\d{0,23}|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i.exec(externalKey || "")?.[1];
}
