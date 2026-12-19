import * as vscode from 'vscode';
import { extname } from 'node:path';
import hljs from 'highlight.js/lib/common';

// 右侧虚拟文档使用专用语言来限定 diffEditor 设置。复用会话代码块的高亮器，
// 转成 VS Code 语义标记，让当前主题决定颜色。只处理编辑器请求的行，不解析整个大文件。
const scopes: Record<string, string> = {
  keyword: 'keyword', literal: 'keyword', comment: 'comment', string: 'string', regexp: 'regexp',
  number: 'number', built_in: 'type', type: 'type', 'title.class': 'class', 'title.function': 'function',
  attr: 'property', variable: 'variable', params: 'parameter', property: 'property', meta: 'macro',
};
const legend = new vscode.SemanticTokensLegend([...new Set(Object.values(scopes))]);
type Fragment = { scope?: string; children: (Fragment | string)[] };

export function registerDiffSyntax(scheme: string) {
  return vscode.languages.registerDocumentRangeSemanticTokensProvider({ scheme, language: scheme }, {
    provideDocumentRangeSemanticTokens(document, range) {
      const extension = extname(document.uri.path).slice(1);
      const language = extension === 'tsx' ? 'ts' : extension === 'jsx' ? 'js' : extension;
      if (!language || !hljs.getLanguage(language)) return;
      const text = document.getText(range);
      if (text.length > 96000) return;
      // 直接遍历 highlight.js 11 的原文节点，避免 HTML 转义导致代码列号偏移。
      const result = hljs.highlight(text, { language });
      const root = (result._emitter as { rootNode?: Fragment }).rootNode;
      if (!root || result.errorRaised) return;
      const builder = new vscode.SemanticTokensBuilder();
      let { line, character } = range.start;
      function visit(node: Fragment, inherited = -1) {
        const type = node.scope ? legend.tokenTypes.indexOf(scopes[node.scope]) : inherited;
        for (const child of node.children) {
          if (typeof child !== 'string') { visit(child, type); continue; }
          for (const [i, part] of child.split(/\r?\n/).entries()) {
            if (i) { line++; character = 0; }
            if (type >= 0 && part.length) builder.push(line, character, part.length, type);
            character += part.length;
          }
        }
      }
      visit(root);
      return builder.build();
    },
  }, legend);
}
