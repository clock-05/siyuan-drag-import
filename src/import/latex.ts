/**
 * LaTeX 定界符 → 思源公式语法（纯文本转换，不碰 DOM）。
 *
 * 为什么导入插件必须自己做这一步：
 *
 * 建文档走的是 `/api/filetree/createDocWithMd`，内核在 `model.CreateWithMarkdown` 里用
 * `util.NewLute()` 解析，那份配置**没有** `SetLatexMath`（它只在粘贴/导入那条路径上开），
 * 所以 `\(...\)`、`\[...\]` 这些定界符它一个都不认，原样留在正文里。
 *
 * 更糟的是 `util.NewLute()` 会跟随「编辑器 → Markdown 语法 → 上标」这个设置（默认开）
 * 打开 `SetSup`。公式没被识别成公式，里面的 `^` 就成了普通上标的定界符：
 *   e^{-|z|^2}   →   e<sup>{-|z|</sup>2}
 * 两个 `^` 隔着半个公式配对，公式当场碎掉，连后面的中文都可能被卷进 <sup>。
 *
 * 所以导入前先把公式改成思源自己的写法（行内 `$…$`、块级 `$$`）。进了公式，
 * `^` 就归 KaTeX 管，上标语法碰不到它。
 *
 * 与 siyuan-latex-paste 的 `src/latex.ts` 同源，但那边要兼顾「原生兼容开着时让路」，
 * 这里的目标只有一个：把内容整成 createDocWithMd 能正确吃下的形态。
 */

export interface LatexConvertResult {
  text: string;
  /** 实际转换掉的公式个数，0 表示内容没有变化 */
  count: number;
}

/** 代码块 / 行内代码：这些区域里的内容一律不动 */
const CODE_SEGMENT = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`+[^`\n]*?`+)/g;

/** 已经是思源块级公式的内容，先整段保护起来 */
const DISPLAY_MATH = /\$\$[\s\S]*?\$\$/g;

/** KaTeX 认识、且通常独立成块的 LaTeX 环境 */
export const LATEX_ENV_NAMES =
  "equation\\*?|align\\*?|alignat\\*?|flalign\\*?|gather\\*?|multline\\*?|eqnarray\\*?|displaymath|math";

/**
 * 定界符前的反斜杠必须是「奇数个」，也就是没有被转义过。
 * 内容一旦经过 Markdown 转义，\[ 会变成 \\\[，那表示的是字面文本，再处理就拼出畸形结果。
 */
const ENV_RE = new RegExp(
  `(?<!\\\\)\\\\begin\\{(${LATEX_ENV_NAMES})\\}([\\s\\S]*?)(?<!\\\\)\\\\end\\{\\1\\}`,
  "g",
);
const BRACKET_RE = /(?<!\\)\\\[([\s\S]*?)(?<!\\)\\\]/g;
const PAREN_RE = /(?<!\\)\\\(([\s\S]*?)(?<!\\)\\\)/g;

const PLACEHOLDER_OPEN = "\u0000";
const PLACEHOLDER_CLOSE = "\u0001";

const placeholder = (index: number) => `${PLACEHOLDER_OPEN}M${index}${PLACEHOLDER_CLOSE}`;
const PLACEHOLDER_RE = new RegExp(`${PLACEHOLDER_OPEN}M(\\d+)${PLACEHOLDER_CLOSE}`, "g");

/** 行内公式。内容里的 $ 要转义，否则会破坏定界。 */
function inlineMath(inner: string): string {
  const body = inner.trim().replace(/\s*\n\s*/g, " ");
  if (!body) {
    return "";
  }
  return `$${body.replace(/(?<!\\)\$/g, "\\$")}$`;
}

/** 块级公式，前后留空行让它独立成块 */
function blockMath(inner: string): string {
  const body = inner.replace(/^\s*\n+/, "").replace(/\n+\s*$/, "").trim();
  if (!body) {
    return "";
  }
  return `\n\n$$\n${body.replace(/(?<!\\)\$/g, "\\$")}\n$$\n\n`;
}

/** 判断「独占一行」时最多往两侧看多少字符：再长只能是空白，当行首/行尾即可 */
const STANDALONE_SCAN = 512;

/**
 * 判断一段内容是否独占一行。
 *
 * 逐字符往两边扫，**不能**拿 whole.slice(0, offset) 再跑正则 ——
 * 一次导入可能有上万个公式，每次都切一遍整篇就是 O(n²)。
 */
function isStandalone(whole: string, offset: number, length: number): boolean {
  const isBlank = (ch: string) => ch === " " || ch === "\t" || ch === "\r";

  for (let i = offset - 1, steps = 0; i >= 0 && steps < STANDALONE_SCAN; i -= 1, steps += 1) {
    const ch = whole[i];
    if (ch === "\n") {
      break;
    }
    if (!isBlank(ch)) {
      return false;
    }
  }
  for (let i = offset + length, steps = 0; i < whole.length && steps < STANDALONE_SCAN; i += 1, steps += 1) {
    const ch = whole[i];
    if (ch === "\n") {
      return true;
    }
    if (!isBlank(ch)) {
      return false;
    }
  }
  return true;
}

/** 匹配位置所在的那一行是不是表格行。表格单元格里塞不进多行 `$$`，只能退成行内。 */
const TABLE_SCAN = 4000;

function inTableRow(whole: string, offset: number): boolean {
  let start = offset;
  while (start > 0 && whole[start - 1] !== "\n" && offset - start < TABLE_SCAN) {
    start -= 1;
  }
  let end = offset;
  while (end < whole.length && whole[end] !== "\n" && end - offset < TABLE_SCAN) {
    end += 1;
  }
  return whole.slice(start, end).trim().startsWith("|");
}

/**
 * 两个定界符之间写的是「一段话」，不是公式。
 * 判据刻意收得很窄：**含中文，且一个数学符号都没有**。
 * 正常公式里哪怕有 \text{若}，前面也有反斜杠，不会被误判。
 */
function looksLikeProse(body: string): boolean {
  if (!/[\u4e00-\u9fa5]/.test(body)) {
    return false;
  }
  return !/[\\^_=<>+\-*/]/.test(body);
}

/** 内容中间夹着空行 —— 说明这两个定界符根本配不成一对（公式不可能跨空行） */
function spansParagraphs(body: string): boolean {
  return /\n[ \t]*\n/.test(body);
}

/** 思源的行内公式不能跨行（Lute 见到 \n 就放弃），跨行的 `\( … \)` 一律不转 */
function spansLines(body: string): boolean {
  return body.includes("\n");
}

function convertSegment(segment: string): LatexConvertResult {
  let count = 0;
  let blockInserted = false;
  const stash: string[] = [];

  /** 块级公式落点：表格行里降级成行内，其余原样插块 */
  const placeBlock = (inner: string, offset: number, whole: string): string | null => {
    const converted = inTableRow(whole, offset) ? inlineMath(inner) : blockMath(inner);
    if (!converted) {
      return null;
    }
    count += 1;
    blockInserted = blockInserted || !inTableRow(whole, offset);
    stash.push(converted);
    return placeholder(stash.length - 1);
  };

  // 1. 已经是 $$ ... $$ 的：独占行就原样保护，夹在文字中间升级成公式块。
  //
  // 行中间的 $$ 在 ProtyleWYSIWYG 下不会被当成公式块：Lute 只吃掉一个 $ 当普通文本，
  // 剩下的 $ 去和后面公式的 $ 配对，中文段落会被吞进行内公式。
  let text = segment.replace(DISPLAY_MATH, (matched: string, offset: number, whole: string) => {
    if (isStandalone(whole, offset, matched.length)) {
      stash.push(matched);
      return placeholder(stash.length - 1);
    }
    const inner = matched.slice(2, -2);
    // 落单的 $$ 可能一直配到后文去，中间隔着整段中文或空行。这种不要包成公式
    if (looksLikeProse(inner) || spansParagraphs(inner)) {
      stash.push(matched);
      return placeholder(stash.length - 1);
    }
    return placeBlock(inner, offset, whole) ?? matched;
  });

  // 2. LaTeX 环境（\begin{align} … \end{align}）—— 内核这条路完全不认，必须包成 $$ 块
  text = text.replace(ENV_RE, (matched: string, env: string, body: string, offset: number, whole: string) => {
    // 环境体里可能还带着 \[ \]，先藏起来，别被后面的步骤再包一层。
    // 体里的空行要压掉：$$ 块中间出现空行会被思源判成块的结束，公式从中间断开。
    const normalized = body.replace(/\n[ \t]*\n/g, "\n");
    return placeBlock(`\\begin{${env}}${normalized}\\end{${env}}`, offset, whole) ?? matched;
  });

  // 3. \[ ... \] —— LaTeX 的块级定界符，一律当公式块（句中也是，理由同 latex-paste）
  text = text.replace(
    BRACKET_RE,
    (matched: string, inner: string, offset: number, whole: string) => {
      // 跨空行的 \[ 说明这两个定界符根本配不成一对（真配上了也会把块撑断），原样留着；
      // 句子中间的 \[见附录\] 同理，不是公式
      if (spansParagraphs(inner)) {
        return matched;
      }
      if (!isStandalone(whole, offset, matched.length) && looksLikeProse(inner)) {
        return matched;
      }
      return placeBlock(inner, offset, whole) ?? matched;
    },
  );

  // 4. \( ... \)
  text = text.replace(PAREN_RE, (matched: string, inner: string) => {
    if (looksLikeProse(inner) || spansLines(inner)) {
      return matched;
    }
    const converted = inlineMath(inner);
    if (!converted) {
      return matched;
    }
    count += 1;
    return converted;
  });

  // 5. 还原被保护的块级公式
  if (stash.length > 0) {
    text = text.replace(PLACEHOLDER_RE, (_matched, index: string) => stash[Number(index)]);
  }

  // 块级公式前后会堆出多余空行，压回最多一空行
  if (blockInserted) {
    text = text.replace(/\n{3,}/g, "\n\n");
  }

  return { text, count };
}

/**
 * 把 Markdown 里的 LaTeX 定界符换成思源公式语法。
 * 代码块、行内代码里的内容不动。
 */
export function convertLatex(input: string): LatexConvertResult {
  if (!input) {
    return { text: input, count: 0 };
  }

  const parts = input.split(CODE_SEGMENT);
  let count = 0;

  const output = parts.map((part, index) => {
    // split 带捕获组时，奇数位是代码段，原样保留
    if (index % 2 === 1) {
      return part;
    }
    const result = convertSegment(part);
    count += result.count;
    return result.text;
  });

  return { text: output.join(""), count };
}
