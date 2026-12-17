import { beforeEach, describe, expect, it, vi } from 'vitest';

// 只 mock 换名本身：重试逻辑的判据全在错误码上，真跑路径 IO 反而会把「瞬时占用」测成随机
const mocks = vi.hoisted(() => ({ sync: vi.fn(), async: vi.fn() }));
vi.mock('node:fs', () => ({ renameSync: mocks.sync }));
vi.mock('node:fs/promises', () => ({ rename: mocks.async }));

import { renameSyncWithRetry, renameWithRetry } from '../renameWithRetry.js';

beforeEach(() => {
  // 调用次数是断言对象，逐个用例归零；实现也一并清掉，避免 once 队列串味
  mocks.sync.mockReset();
  mocks.async.mockReset();
});

function errno(code: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: mocked`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('renameWithRetry（占用类错误短退避重试）', () => {
  it('同步：EPERM 两次后成功，共尝试 3 次', () => {
    mocks.sync
      .mockImplementationOnce(() => {
        throw errno('EPERM');
      })
      .mockImplementationOnce(() => {
        throw errno('EBUSY');
      })
      .mockImplementationOnce(() => undefined);
    renameSyncWithRetry('a.tmp', 'a');
    expect(mocks.sync).toHaveBeenCalledTimes(3);
  });

  it('同步：非占用类错误（ENOENT）立刻抛，不做退避', () => {
    mocks.sync.mockImplementationOnce(() => {
      throw errno('ENOENT');
    });
    expect(() => renameSyncWithRetry('missing', 'b')).toThrow(/ENOENT/);
    expect(mocks.sync).toHaveBeenCalledTimes(1);
  });

  it('同步：退避耗尽仍占用则原样抛出，共 4 次尝试', () => {
    mocks.sync.mockImplementation(() => {
      throw errno('EACCES');
    });
    expect(() => renameSyncWithRetry('c.tmp', 'c')).toThrow(/EACCES/);
    expect(mocks.sync).toHaveBeenCalledTimes(4);
  });

  it('异步：EBUSY 两次后成功，共尝试 3 次', async () => {
    mocks.async
      .mockRejectedValueOnce(errno('EBUSY'))
      .mockRejectedValueOnce(errno('EPERM'))
      .mockResolvedValueOnce(undefined);
    await renameWithRetry('d-staged', 'd');
    expect(mocks.async).toHaveBeenCalledTimes(3);
  });

  it('异步：非占用类错误（EXDEV）立刻抛', async () => {
    mocks.async.mockRejectedValueOnce(errno('EXDEV'));
    await expect(renameWithRetry('x', 'y')).rejects.toThrow(/EXDEV/);
    expect(mocks.async).toHaveBeenCalledTimes(1);
  });
});
