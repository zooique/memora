/**
 * 追加式审计（只 append，不就地改写）—— 远程桥的可回溯留痕
 *
 * 设计源：docs/方案-手机远程控制-20261110.md
 *   - §16.2 G5：追加式审计，落 `globalStorage`，**不写 `.memora`**（避免污染用户数据）
 *   - §5.6：业务授权层（L3）负责审计留痕；审计不碰密钥材料
 *
 * 为什么要有本文件：配对 / 拒绝 / 限流这些安全事实必须能事后回查（谁在何时从哪来试过什么）。
 * 一条事件一行 JSON 是唯一能「只追加 + 可机读」的最小形态。
 *
 * 边界：
 *   - **审计失败不得拖垮桥**：sink 抛错只记日志，`record()` 永不 reject；
 *   - **卡住同样不许静默**：`sink.append` 超过 `AUDIT_WRITE_TIMEOUT_MS` 未返回即判「没落盘」，
 *     走同一条「记日志」出口（卡住与成功外观相同，曾是取证链整条断掉的真因）；
 *   - 不做轮转 / 压缩 / 读取（那是运维面，不在本切片）；
 *   - 不 import vscode 与 fs：落盘目标经 `RemoteAuditSink` 注入。
 */

/** 一条审计事件（`at` 由审计日志统一盖戳，调用方不传） */
export interface RemoteAuditEvent {
  /** 事件时刻（epoch ms） */
  at: number;
  /** 事件名（如 `device_paired` / `pairing_rejected` / `hello_fp_mismatch`） */
  event: string;
  /** 相关设备指纹（若涉及设备） */
  deviceFp?: string;
  /** 来源 IP（若可取得） */
  ip?: string;
  /** 补充说明（如拒绝原因、错误摘要） */
  detail?: string;
}

/** 追加口（宿主用 `fs.promises.appendFile` 实现；收到的行**不含换行**，由 sink 补） */
export interface RemoteAuditSink {
  append(line: string): Promise<void>;
}

/**
 * 单条审计写入的等待上限（毫秒）
 *
 * 存在的理由（2026-12-23 真机实测的直接教训）：`record` 原先只 `await sink.append`，
 * 而 sink 内部第一句是 `await mkdir`。一旦这次 mkdir 在宿主里不 settle（既不 resolve 也不
 * reject），append 就永远不返回，record 的 `catch` 也永远不触发 —— 于是「写进去了」与
 * 「一个字节都没写」在外部**完全同形**。当天取证链就是这么断的：探针证明 append 被调用、
 * 路径正确、没有任何异常，可日志文件一行都没有。
 *
 * 取值理由：正常 append 是毫秒级；磁盘/ACL 慢到 5s 已属异常。超过就判「这条没落盘」并
 * 计入日志，不再无限等——审计是旁路证据，不能因为一条写不动就永远悬着。
 */
export const AUDIT_WRITE_TIMEOUT_MS = 5_000;

/**
 * 审计日志（无状态，除注入的 sink / 时钟 / 日志口）
 */
export class RemoteAuditLog {
  constructor(
    private readonly sink: RemoteAuditSink,
    private readonly now: () => number = Date.now,
    private readonly log: (message: string) => void = () => undefined,
    private readonly writeTimeoutMs: number = AUDIT_WRITE_TIMEOUT_MS,
  ) {}

  /**
   * 记录一条事件（一条一行 JSON）
   *
   * 永不抛出：审计是旁路证据，不能让「写日志失败」把桥的连接或握手判死。
   * 也永不无限等待：超过 `writeTimeoutMs` 仍未返回即判「没落盘」并计入日志（见常量注释）。
   *
   * @param evt 事件内容（`at` 自动补齐）
   */
  async record(evt: Omit<RemoteAuditEvent, 'at'>): Promise<void> {
    const line = JSON.stringify({ at: this.now(), ...evt });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.sink.append(line),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`append 超过 ${this.writeTimeoutMs}ms 未返回`)),
            this.writeTimeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      this.log(`[REMOTE-AUDIT] 追加审计行失败：${String(err)}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
