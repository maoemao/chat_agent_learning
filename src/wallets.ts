/**
 * 模拟账本数据源与精确金额计算（金额运算绝不交给大模型，也不用 JS 浮点数）
 *
 * 重点学习点：
 * 1. 单一数据源（Single Source of Truth）：查余额和买手机资格检查共用这一份账本，
 *    避免出现“刚查到余额够，转头买手机又说余额不足”的数据口径分裂。
 * 2. 部分失败建模：readBalances 把成功读到的明细放进 `rows`，超时的钱包放进 `missing`，
 *    绝不把读取超时的钱包伪装成“余额 0 元”。
 * 3. BigInt 按“分”计算：JS 里 `0.1 + 0.2 !== 0.3`，金融金额必须转成整数分再比大小和求和。
 */
import type { Fact, LedgerScenario, Row, Scope } from './types.ts';

/** 固定的模拟账本：支付宝 5,000 元，银行卡 45,000 元，合计 50,000 元 */
const balances: Row[] = [
  { wallet: 'alipay', amount: '5000.00' },
  { wallet: 'bank', amount: '45000.00' },
];

/**
 * 按范围读取钱包余额，返回类型为 'balances' 的后端证据（Fact）。
 * @param scope    要查的范围：'all' | 'alipay' | 'bank'
 * @param scenario 'bank_timeout' 时会故意让 bank 落入 missing 数组，用于演练上游接口超时
 */
export function readBalances(
  scope: Scope,
  scenario: LedgerScenario = 'normal',
): Extract<Fact, { kind: 'balances' }> {
  const fact: Extract<Fact, { kind: 'balances' }> = {
    kind: 'balances',
    scope,
    rows: [],
    missing: [],
    source: 'demo-wallets',
    asOf: '2026-01-01T00:00:00Z',
  };

  for (const row of balances) {
    // 非全量查询时，跳过不是目标钱包的行
    if (scope !== 'all' && scope !== row.wallet) continue;

    if (row.wallet === 'bank' && scenario === 'bank_timeout') {
      // 模拟银行卡超时：记入 missing，不向 rows 塞 0 元
      fact.missing.push({ wallet: row.wallet, reason: 'timeout' });
    } else {
      // 拷贝对象放入 rows，防止外部意外修改原始账本常量
      fact.rows.push({ ...row });
    }
  }
  return fact;
}

/**
 * 将人民币“元”字符串（如 "5000.00" 或 "20000"）精确转为“分”的 BigInt 整数。
 * 例："10000.00" -> 1000000n；"9999.99" -> 999999n
 */
export function toCents(yuan: string): bigint {
  const [whole, decimal = ''] = yuan.split('.');
  return BigInt(whole) * 100n + BigInt(decimal.padEnd(2, '0'));
}

/** 对多行余额按分精确求和，再格式化回两位小数字符串（如 "50000.00"） */
export function sumBalances(rows: Row[]): string {
  const total = rows.reduce((sum, row) => sum + toCents(row.amount), 0n);
  return `${total / 100n}.${String(total % 100n).padStart(2, '0')}`;
}
