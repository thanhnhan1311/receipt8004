// Receipts saved in this browser. A receipt code is a bearer secret for exactly one review, so the
// app also asks people to keep their own copy.
const KEY = "receipt8004.receipts.v1";

export function listReceipts() {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]");
  } catch {
    return [];
  }
}

function save(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {}
}

export function addReceipt(r) {
  const list = listReceipts().filter((x) => x.code !== r.code);
  list.unshift({ ...r, createdAt: r.createdAt ?? Date.now() });
  save(list);
}

export function updateReceipt(code, patch) {
  save(listReceipts().map((x) => (x.code === code ? { ...x, ...patch } : x)));
}

export function removeReceipt(code) {
  save(listReceipts().filter((x) => x.code !== code));
}

export function findReceipt(code) {
  return listReceipts().find((x) => x.code === code) ?? null;
}
