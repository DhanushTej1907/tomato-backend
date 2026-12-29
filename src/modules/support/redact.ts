// Removes private data a person may type into a question. It runs before the question is sent
// to Google and before it is saved. It finds common forms, not every possible one.
const PRIVATE: RegExp[] = [
  /[^\s@]+@[^\s@]+\.[^\s@]+/g, // email address
  /\beyJ[\w-]*\.[\w-]*(\.[\w-]*)?/g, // JWT: every one starts with eyJ, which is {" in base64url
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, // our ids (UUID)
  /[\w-]{24,}/g, // any other long key or token
  /\+?\d(?:[\s().-]*\d){7,}/g, // phone number: 8 or more digits, with or without separators
];

export function redact(text: string): string {
  return PRIVATE.reduce((result, pattern) => result.replace(pattern, '[removed]'), text);
}
