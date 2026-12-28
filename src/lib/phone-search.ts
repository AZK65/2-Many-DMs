export function phoneScore(query: string, ...numbers: (string | null | undefined)[]) {
  const digits = query.replace(/\D/g, "");
  if (digits.length < 3 || !/^\+?[\d ().-]+$/.test(query)) return 0;
  let score = 0;
  for (const number of numbers) {
    if (!number || !/^\+?[\d ().-]+$/.test(number)) continue;
    const candidate = number.replace(/\D/g, "");
    if (candidate === digits) return 500;
    if (candidate.includes(digits)) score = 400;
  }
  return score;
}
