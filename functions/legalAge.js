// Faixa etária a partir da data de nascimento (Termos, seção 2; LGPD, art. 14).
// Só a faixa é guardada; dia, mês e ano não ficam no banco.
const MINIMUM_AGE = 13;
const ADULT_AGE = 18;

/**
 * Idade completa em anos. Com o dia, a conta é exata. Sem o dia (versões antigas do
 * app enviavam só mês e ano), vale o pior caso: no mês do aniversário conta como
 * ainda não feito. Devolve null quando a data é inválida ou está no futuro.
 */
function ageFrom(birthMonth, birthYear, now = new Date(), birthDay = null) {
  const month = Number(birthMonth);
  const year = Number(birthYear);
  const nowYear = now.getUTCFullYear();
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(year) || year < nowYear - 120 || year > nowYear) return null;
  const nowMonth = now.getUTCMonth() + 1;

  if (birthDay === null || birthDay === undefined) {
    return nowYear - year - (nowMonth > month ? 0 : 1);
  }
  const day = Number(birthDay);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth) return null;
  if (Date.UTC(year, month - 1, day) > now.getTime()) return null;
  const nowDay = now.getUTCDate();
  const hadBirthday = nowMonth > month || (nowMonth === month && nowDay >= day);
  return nowYear - year - (hadBirthday ? 0 : 1);
}

/** 'child' (menos de 13), 'teen' (13 a 17), 'adult' ou null (data inválida). */
function ageBracket(birthMonth, birthYear, now = new Date(), birthDay = null) {
  const age = ageFrom(birthMonth, birthYear, now, birthDay);
  if (age === null || age < 0) return null;
  if (age < MINIMUM_AGE) return 'child';
  if (age < ADULT_AGE) return 'teen';
  return 'adult';
}

module.exports = { ageFrom, ageBracket, MINIMUM_AGE, ADULT_AGE };
