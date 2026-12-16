// Template for backend/lib/workiz-data.js (gitignored: it holds real customer PII).
// Copy this file to workiz-data.js and fill it from a Workiz export.
// Keys are lowercased emails. n=name p=plan b=bins d=trash day a=service address z=zip.
// Example entry:
//   "jane@example.com": { "a": "123 Main St, Thousand Oaks, CA 91360", "b": 2, "d": "Monday", "n": "Jane Doe", "p": "monthly", "z": "91360" }
export const WORKIZ = {};
