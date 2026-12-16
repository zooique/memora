/**
 * 富增量 spec → 下行帧（**唯一分派点**）
 *
 * 为什么单独成文：桥的 `pushRich` 若自写 if/else 分派，就多出第二份「哪个 spec 走哪个
 * 构造点」的清单，与 `RichDeltaSpec` 联合各自漂移且无测试能拦（联合加了成员，分派漏掉
 * 只会表现为「该帧永不发出」）。这里改成对 union 穷尽分派：加成员不补分支 → typecheck 红。
 *
 * 边界：**只做形状映射，不判能力门控**——门控是设备维度（`hello_ok.caps`），归桥；
 * 帧形状归协议层各构造点（本文件不复刻任何字段，只传参）。
 */
import {
  buildAppendTextDeltaFrame,
  buildDraftDeltaFrame,
  buildProcessEventDeltaFrame,
  buildQueueDeltaFrame,
  buildUserMessageDeltaFrame,
  type EvtFrame,
} from './remoteBridgeProtocol.js';
import type { RichDeltaSpec } from './remoteDeltaDiff.js';

/**
 * 把一条富增量 spec 落成帧
 *
 * @param sid 会话定址
 * @param seq 水位（由桥分配，此处不校验归属）
 * @param spec 差分层产出的增量规格
 */
export function buildRichDeltaFrame(sid: string, seq: number, spec: RichDeltaSpec): EvtFrame {
  switch (spec.kind) {
    case 'user_message':
      return buildUserMessageDeltaFrame(sid, seq, spec.roundId, spec.userMessage, spec.createdAt);
    case 'append_text':
      return buildAppendTextDeltaFrame(sid, seq, spec.roundId, spec.text);
    case 'queue':
      return buildQueueDeltaFrame(sid, seq, spec.items);
    case 'draft':
      return buildDraftDeltaFrame(sid, seq, { text: spec.text, revision: spec.revision });
    case 'process_event':
      return buildProcessEventDeltaFrame(sid, seq, spec.roundId, spec.event);
  }
}
