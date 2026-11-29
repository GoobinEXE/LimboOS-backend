// Faixa etária a partir de mês e ano de nascimento (Termos, seção 2; LGPD, art. 14).
// Só a faixa é guardada; mês e ano não ficam no banco.
const MINIMUM_AGE = 13;
const ADULT_AGE = 18;

/**
 * Idade completa no pior caso: no mês do aniversário conta como ainda não feito.
 * Devolve null quando mês ou ano são inválidos.
 */
function ageFrom(birthMonth, birthYear, now = new Date()) {
  const month = Number(birthMonth);
  const year = Number(birthYear);
  const nowYear = now.getUTCFullYear();
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(year) || year < nowYear - 120 || year > nowYear) return null;
  const nowMonth = now.getUTCMonth() + 1;
  return nowYear - year - (nowMonth > month ? 0 : 1);
}

/** 'child' (menos de 13), 'teen' (13 a 17), 'adult' ou null (data inválida). */
function ageBracket(birthMonth, birthYear, now = new Date()) {
  const age = ageFrom(birthMonth, birthYear, now);
  if (age === null || age < 0) return null;
  if (age < MINIMUM_AGE) return 'child';
  if (age < ADULT_AGE) return 'teen';
  return 'adult';
}

module.exports = { ageFrom, ageBracket, MINIMUM_AGE, ADULT_AGE };
