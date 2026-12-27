// A DOMParser for the tests, as Node has none: well-formed HTML only, with the few
// DOM methods the extension uses. Not an HTML parser: it does not repair the markup.
const VOID = new Set(["img", "br", "hr", "meta", "link", "base", "input", "source"]);
const RAW = new Set(["style", "script"]);
const decode = text => text.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&amp;/g, "&");

class Element {
  constructor(name, attributes = new Map()) {
    Object.assign(this, { localName: name, attributes, children: [], parent: null });
  }
  append(child) {
    if (child instanceof Element) child.parent = this;
    this.children.push(child);
  }
  remove() {
    this.parent.children = this.parent.children.filter(c => c !== this);
  }
  hasAttribute(name) { return this.attributes.has(name); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  getAttributeNames() { return [...this.attributes.keys()]; }
  removeAttribute(name) { this.attributes.delete(name); }
  querySelectorAll(selector) {
    const names = selector.split(",").map(s => s.trim());
    const found = [];
    const visit = el => {
      for (const child of el.children) {
        if (!(child instanceof Element)) continue;
        if (names.includes("*") || names.includes(child.localName)) found.push(child);
        // Its content is a separate document fragment
        if (child.localName !== "template") visit(child);
      }
    };
    visit(this);
    return found;
  }
  get textContent() { return this.children.map(c => (c instanceof Element ? c.textContent : c)).join(""); }
  get innerHTML() { return this.children.map(c => (c instanceof Element ? c.outerHTML : c)).join(""); }
  get outerHTML() {
    const attributes = [...this.attributes]
      .map(([k, v]) => ` ${k}="${v.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`).join("");
    const start = `<${this.localName}${attributes}>`;
    return VOID.has(this.localName) ? start : `${start}${this.innerHTML}</${this.localName}>`;
  }
}

class DOMParser {
  parseFromString(html) {
    const root = new Element("html");
    const head = new Element("head");
    const body = new Element("body");
    root.append(head);
    root.append(body);
    let current = body;
    const token = /<!--[\s\S]*?-->|<\/([\w:-]+)\s*>|<([\w:-]+)((?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'|[^\s>"']+))?)*)\s*\/?>|[^<]+/g;
    for (let m; (m = token.exec(html));) {
      const [text, end, start, attributes] = m;
      if (end) {
        current = current.parent;
      } else if (start) {
        const name = start.toLowerCase();
        const el = new Element(name, new Map(
          [...attributes.matchAll(/([\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g)]
            .map(([, key, a, b, c]) => [key.toLowerCase(), decode(a ?? b ?? c ?? "")])
        ));
        const leading = current === body && !body.children.length && name === "style";
        (leading ? head : current).append(el);
        if (RAW.has(name)) {
          const close = html.indexOf(`</${name}>`, token.lastIndex);
          el.append(html.slice(token.lastIndex, close));
          token.lastIndex = close + name.length + 3;
        } else if (!VOID.has(name)) {
          current = el;
        }
      } else {
        current.append(text);
      }
    }
    return { head, body, querySelectorAll: selector => root.querySelectorAll(selector) };
  }
}

module.exports = { DOMParser };
