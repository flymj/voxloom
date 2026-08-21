export type KnowledgeUse = "skip" | "search";

const PHATIC =
  /^(你好啊?|您好啊?|哈喽|嗨|在吗|在不在|早上好|中午好|下午好|晚上好|晚安|谢谢(?:你|您)?|感谢|多谢|收到|好的|嗯+|哈哈+|ok|okay|hi|hello|hey|thanks|thank you)([啊呀吧哈。！!？?～~\s]*)$/iu;

const CJK_QUESTION =
  /什么|怎么|怎样|如何|为何|为什么|哪里|哪个|哪些|谁|是否|能否|可否|多少|多久|啥|吗|呢|？/;

const EN_QUESTION = /\b(what|why|how|when|where|who|which|whose)\b|\?/i;

const KNOWLEDGE_SEEKING =
  /介绍|解释|说明|查询|查一下|搜一下|总结|对比|区别|原理|概述|定义|含义|是什么|怎么办|怎么做|帮我查|帮我看/;

export function isKnowledgeQuestion(message: string): boolean {
  const text = message.normalize("NFKC").trim();
  if (text === "") return false;
  if (PHATIC.test(text)) return false;
  return CJK_QUESTION.test(text) || EN_QUESTION.test(text) || KNOWLEDGE_SEEKING.test(text);
}

// Local intake intent: greetings and other non-questions never touch the
// installation knowledge index. A question searches only when that
// installation actually has active knowledge to search.
export function decideKnowledgeUse(input: {
  message: string;
  hasActiveKnowledge: boolean;
}): KnowledgeUse {
  if (!input.hasActiveKnowledge) return "skip";
  if (!isKnowledgeQuestion(input.message)) return "skip";
  return "search";
}
