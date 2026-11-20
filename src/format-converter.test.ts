import { Card, CardText, emoji, Field, Fields, parseMarkdown } from "chat";
import { describe, expect, it } from "vitest";
import { SupergreenFormatConverter } from "./format-converter";

const converter = new SupergreenFormatConverter();

describe("SupergreenFormatConverter", () => {
  describe("toAst", () => {
    it("parses WhatsApp bold, italic, and strikethrough into mdast", () => {
      const ast = converter.toAst("Hello *world* _italic_ ~gone~");
      expect(ast.type).toBe("root");
      const paragraph = ast.children[0];
      expect(paragraph.type).toBe("paragraph");
      if (paragraph.type === "paragraph") {
        const types = paragraph.children.map((c) => c.type);
        expect(types).toContain("strong");
        expect(types).toContain("emphasis");
        expect(types).toContain("delete");
      }
    });

    it("preserves inline code and fenced code blocks without altering markers", () => {
      const ast = converter.toAst("Run `*not-bold*` or:\n```*also-code*```");
      const rendered = converter.fromAst(ast);
      expect(rendered).toContain("`*not-bold*`");
      expect(rendered).toContain("*also-code*");
    });
  });

  describe("fromAst", () => {
    it("renders markdown AST to WhatsApp formatting", () => {
      const ast = parseMarkdown(
        "# Title\n\n**bold** _italic_ ~~strike~~ `code`\n\n[Supergreen](https://supergreen.cc)\n\n> quoted\n\n- one\n- two",
      );
      const output = converter.fromAst(ast);

      expect(output).toContain("*Title*");
      expect(output).toContain("*bold*");
      expect(output).toContain("_italic_");
      expect(output).toContain("~strike~");
      expect(output).toContain("`code`");
      expect(output).toContain("Supergreen (https://supergreen.cc)");
      expect(output).toContain("> quoted");
      expect(output).toContain("• one");
      expect(output).toContain("• two");
    });

    it("renders bare URLs without duplicating label", () => {
      const ast = parseMarkdown(
        "[https://supergreen.cc](https://supergreen.cc)",
      );
      expect(converter.fromAst(ast)).toBe("https://supergreen.cc");
    });
  });

  describe("renderPostable", () => {
    it("renders plain strings and resolves Chat SDK emoji placeholders", () => {
      const result = converter.renderPostable(
        `${emoji.thumbs_up} Great job!`,
      );
      expect(result).toContain("👍");
      expect(result).toContain("Great job!");
    });

    it("renders Card elements as WhatsApp-formatted fallback text", () => {
      const card = Card({
        title: "Order Status",
        children: [
          CardText("Your package is on the way."),
          Fields([Field({ label: "ETA", value: "Tomorrow" })]),
        ],
      });

      const rendered = converter.renderPostable(card);
      expect(rendered).toContain("*Order Status*");
      expect(rendered).toContain("Your package is on the way.");
      expect(rendered).toContain("ETA");
      expect(rendered).toContain("Tomorrow");
    });

    it("respects explicit fallbackText on PostableCard", () => {
      const card = Card({ title: "Ignored Title", children: [] });
      const rendered = converter.renderPostable({
        card,
        fallbackText: "Custom fallback",
      });
      expect(rendered).toBe("Custom fallback");
    });
  });
});
