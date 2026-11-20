import {
  cardToFallbackText,
  normalizeCodeFences,
} from "@chat-adapter/shared";
import {
  BaseFormatConverter,
  convertEmojiPlaceholders,
  parseMarkdown,
  type AdapterPostableMessage,
  type Content,
  type Root,
} from "chat";

const convertWhatsAppInlineToMarkdown = (segment: string): string => {
  // Preserve inline code spans verbatim while converting WhatsApp's *bold*, _italic_, ~strike~
  const parts = segment.split(/(`[^`]+`)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part
        .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,!?;:)]|$)/g, "$1**$2**")
        .replace(/(^|[\s(])~([^~\n]+)~(?=[\s.,!?;:)]|$)/g, "$1~~$2~~");
    })
    .join("");
};

const resolveEmojiToUnicode = (text: string): string =>
  convertEmojiPlaceholders(text, "whatsapp");

/**
 * Bidirectional format converter between Chat SDK's mdast AST and
 * WhatsApp / Supergreen text formatting (`*bold*`, `_italic_`, `~strike~`, `` `code` ``).
 */
export class SupergreenFormatConverter extends BaseFormatConverter {
  toAst(platformText: string): Root {
    const markdown = normalizeCodeFences(platformText, {
      convertText: convertWhatsAppInlineToMarkdown,
    });
    return parseMarkdown(markdown);
  }

  fromAst(ast: Root): string {
    return resolveEmojiToUnicode(
      this.fromAstWithNodeConverter(ast, (node) => this.nodeToWhatsApp(node)),
    );
  }

  override renderPostable(message: AdapterPostableMessage): string {
    if (typeof message === "string") {
      return resolveEmojiToUnicode(message);
    }
    if ("type" in message && message.type === "card") {
      return resolveEmojiToUnicode(
        cardToFallbackText(message, { boldFormat: "*" }),
      );
    }
    if ("card" in message) {
      return resolveEmojiToUnicode(
        message.fallbackText ??
          cardToFallbackText(message.card, { boldFormat: "*" }),
      );
    }
    return resolveEmojiToUnicode(super.renderPostable(message));
  }

  private nodeToWhatsApp(node: Content): string {
    switch (node.type) {
      case "text":
        return node.value;
      case "break":
        return "\n";
      case "thematicBreak":
        return "---";
      case "strong":
        return `*${this.renderChildren(node.children)}*`;
      case "emphasis":
        return `_${this.renderChildren(node.children)}_`;
      case "delete":
        return `~${this.renderChildren(node.children)}~`;
      case "inlineCode":
        return `\`${node.value}\``;
      case "code":
        return `\`\`\`\n${node.value}\n\`\`\``;
      case "heading":
        return `*${this.renderChildren(node.children)}*`;
      case "link": {
        const label = this.renderChildren(node.children).trim();
        if (!label || label === node.url) {
          return node.url;
        }
        return `${label} (${node.url})`;
      }
      case "image":
        return node.alt ? `${node.alt}: ${node.url}` : node.url;
      case "paragraph":
        return this.renderChildren(node.children);
      case "blockquote":
        return this.renderBlockquote(node, (child) =>
          this.nodeToWhatsApp(child),
        );
      case "list":
        return this.renderList(
          node,
          0,
          (child) => this.nodeToWhatsApp(child),
          "•",
        );
      case "listItem":
        return node.children
          .map((child) => this.nodeToWhatsApp(child))
          .join("\n");
      default:
        return this.defaultNodeToText(node, (child) =>
          this.nodeToWhatsApp(child),
        );
    }
  }

  private renderChildren(children: Content[]): string {
    return children.map((child) => this.nodeToWhatsApp(child)).join("");
  }
}
