import assert from 'node:assert/strict';
import test from 'node:test';

import {
  activeTasks,
  activityLabel,
  overlayHeight,
} from '../../ui/task-bubble.js';

test('只把有任务意义的会话放进气泡', () => {
  const sessions = [
    { id: 'idle', state: 'idle' },
    { id: 'work', state: 'working' },
    { id: 'wait', state: 'blocked' },
  ];
  assert.deepEqual(activeTasks(sessions).map((x) => x.id), ['work', 'wait']);
});

test('状态能转成面向用户的当前动作', () => {
  assert.equal(activityLabel({ state: 'working', sub: 'running' }), '正在运行命令');
  assert.equal(activityLabel({ state: 'blocked', message: '请批准写文件' }), '请批准写文件');
});

test('多任务展开时增加高度并限制最大值', () => {
  assert.equal(overlayHeight(3, false), 130);
  assert.ok(overlayHeight(3, true) > 130);
  assert.equal(overlayHeight(20, true), 376);
});
