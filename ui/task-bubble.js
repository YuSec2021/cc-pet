const ACTIVE_STATES = new Set(['thinking', 'working', 'blocked', 'review', 'failed']);

export function activeTasks(sessions = []) {
  return sessions.filter((session) => ACTIVE_STATES.has(session.state));
}

export function activityLabel(session = {}) {
  if (session.state === 'blocked') return session.message || '等待你的确认';
  if (session.state === 'review') return session.message || '任务已完成';
  if (session.state === 'failed') return session.message || '任务遇到问题';
  if (session.state === 'thinking') return '正在分析任务';
  if (session.sub === 'reading') return '正在读取文件';
  if (session.sub === 'searching') return '正在搜索代码';
  if (session.sub === 'delegating') return `正在协调 ${session.subagents || 1} 个子任务`;
  if (session.sub === 'plugging') return '正在调用工具';
  if (session.sub === 'typing') return '正在整理结果';
  if (session.sub === 'running') return '正在运行命令';
  if (session.tool) return `正在使用 ${session.tool}`;
  return '正在处理任务';
}

export function stateLabel(state) {
  return {
    thinking: '思考中',
    working: '工作中',
    blocked: '等待确认',
    review: '已完成',
    failed: '失败',
  }[state] || state;
}

export function overlayHeight(taskCount, expanded) {
  if (!expanded || taskCount < 2) return 130;
  return Math.min(410, 58 + Math.min(taskCount, 5) * 58 + 28);
}
