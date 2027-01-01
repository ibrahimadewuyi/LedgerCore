import { type AccountStatus, Prisma } from '../../../../generated/prisma/client.ts';

/** What a customer sees. */
export interface AccountView {
  id: string;
  accountNumber: string;
  status: AccountStatus;
  currency: string;
  /** The number of decimals. */
  minorUnit: number;
  /** A string, because a JSON number loses exactness above 2^53 in JavaScript. */
  balanceMinor: string;
}

type Row = Omit<AccountView, 'balanceMinor'> & { balanceMinor: bigint };

/** One statement, so the status and the balance are from the same moment. Oldest first. */
export async function readAccounts(
  database: Pick<Prisma.TransactionClient, '$queryRaw'>, condition: Prisma.Sql,
): Promise<AccountView[]> {
  const rows = await database.$queryRaw<Row[]>`
    SELECT a.id, a.account_number AS "accountNumber", a.status::text, a.currency,
           c.minor_unit AS "minorUnit", b.balance_minor AS "balanceMinor"
    FROM accounts a
    JOIN account_balances b ON b.account_id = a.id
    JOIN supported_currencies c ON c.code = a.currency
    WHERE ${condition}
    ORDER BY a.created_at, a.id`;
  return rows.map((row) => ({ ...row, balanceMinor: row.balanceMinor.toString() }));
}
