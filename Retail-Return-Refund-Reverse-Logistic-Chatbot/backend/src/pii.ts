/** Mask PII (emails, phone numbers, street addresses, payment IDs) before writing to logs or semantic cache. */
export function redactPii(text: string): string {
  if (!text) return text;
  return text
    .replace(/\b([a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]*@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g, "$1***@$2")
    .replace(/\b\d{1,5}\s+[A-Za-z0-9.'\-\s]{2,40}\s+(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Ln|Lane|Dr|Drive|Ct|Court|Way|Pkwy|Parkway|Pl|Place|Cir|Circle)\.?(?:\s*,?\s*(?:Suite|Ste|Apt|Unit|#)\s*[A-Za-z0-9-]+)?\b/gi, "[ADDRESS]")
    .replace(/\b(address\s*[:=]\s*)([^\n;]+)/gi, "$1[ADDRESS]")
    .replace(/(?<!\w)(\+?\d[\d\s\-()]{7,}\d)(?!\w)/g, (m) => {
      const digits = m.replace(/\D/g, "");
      if (digits.length < 8) return m;
      return `***${digits.slice(-4)}`;
    })
    .replace(/\b((?:pay|plink|rpay|tx)_[A-Za-z0-9]{4,})\b/g, (_, id: string) => `${id.slice(0, 5)}***`);
}
