export function appendArbitraryEmailQuote(html: string, quote?: string) {
  return quote ? `${html}<hr>${quote}` : html;
}
