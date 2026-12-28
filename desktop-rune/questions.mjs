export function isCodexQuestionId(id) {
  return typeof id === 'string' && (id.startsWith('desktop-question:') ||
    id.startsWith('agent-question-') ||
    (id.startsWith('question-') && !id.startsWith('question-mcp-')))
}

export function questionReplyKey(id) {
  return typeof id === 'string' && id
    ? id.startsWith('desktop-question:') ? id.slice('desktop-question:'.length) : id
    : undefined
}

export function questionReplyText(replies) {
  if (!Array.isArray(replies)) return ''
  return replies.filter(item => typeof item?.question === 'string' && item.question.trim() &&
    typeof item.answer === 'string' && !item.isSecret && !item.is_secret)
    .map(({ question, answer }) => `问题：${question.trim()}\n回答：${answer.trim()}`).join('\n\n')
}

export const questionChild = Symbol('questionChild')

export function parentQuestionNotice(text) {
  if (typeof text !== 'string' || !/^子代理请示父会话(?: · [^\r\n]+)?\r?\n\{/.test(text)) return undefined
  const [title, payload, instruction] = text.split(/\r?\n/, 3)
  if (!instruction?.startsWith('请在已有授权内自行核实并用 cross_harness_answer ')) return undefined
  try {
    const { taskId, roundId, approvalId, question } = JSON.parse(payload)
    if (!taskId || !roundId || typeof approvalId !== 'string' || typeof question !== 'string' || !question.trim()) return undefined
    return { approvalId, taskId, roundId, text: title.replace('子代理请示父会话', '子代理请示') + '\n' + question }
  } catch { return undefined }
}

export function codexQuestionForm(row, approval, child) {
  if (approval.approvalType !== 'question') return null
  const id = approval.id ?? approval.approvalId
  if (typeof id !== 'string' || !id || (!child && !isCodexQuestionId(id))) return null

  let questions
  try { questions = JSON.parse(approval.detail).questions } catch { return null }
  if (!Array.isArray(questions) || !questions.length) return null
  if (child && (questions.length !== 1 ||
      !['agent/question', 'item/tool/requestUserInput'].includes(approval.method) ||
      typeof questions[0]?.question !== 'string' || !questions[0].question.startsWith('[ask_parent] ') ||
      (approval.method === 'agent/question' && questions[0].id !== 'q0'))) return null
  const fields = []
  for (const question of questions) {
    if (typeof question?.id !== 'string' || typeof question.question !== 'string' ||
      !question.id || !question.question.trim() || question.isSecret || question.is_secret) return null
    const options = []
    for (const option of Array.isArray(question.options) ? question.options : []) {
      const label = typeof option === 'string' ? option : option?.label
      if (typeof label !== 'string' || !label.trim()) continue
      options.push({ value: label, label, description: typeof option?.description === 'string' ? option.description : '' })
    }
    const title = child ? question.question.slice('[ask_parent] '.length).trim() : question.question
    if (!title) return null
    fields.push({ key: question.id, title, type: 'string', required: true, options, custom: options.length > 0 })
  }
  return { id, sessionID: row.info.id,
    title: child ? `子代理请示 · ${child.title || '子代理'}` : approval.title || '需要你的回答',
    fields, metadata: { kind: 'question' }, ...(child && { [questionChild]: child.id }),
  }
}
