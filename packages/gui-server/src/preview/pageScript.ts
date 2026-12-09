// The script preview_* tools run inside a preview page (upstream reads pages through Playwright's
// aria snapshot, apps/server/src/preview/ServerBrowserPage.ts @962ed9cb). It writes the page as an
// aria-style outline whose elements carry refs (`[ref=s2e14]`), and resolves locators the tools
// take: `aria-ref=<ref>`, `css=`, `text=`, `role=<role>[name="…"]`, `xpath=` or plain CSS. Refs
// live in the page, so a navigation or a newer snapshot ends them.
//
// Plain JavaScript in a string: it runs in the page, not here.
export const PAGE_LIBRARY = String.raw`function () {
  const KEY = Symbol.for("openseek.automation");
  if (window[KEY]) return window[KEY];
  const MAX_TREE = 20000;
  const MAX_TEXT = 20000;
  const state = { generation: 0, refs: new Map() };
  const collapse = (text) => String(text || "").replace(/\s+/g, " ").trim();
  const cut = (text, n) => (text.length > n ? text.slice(0, n - 1) + "…" : text);
  const quote = (text) => JSON.stringify(cut(text, 120));

  const HEADINGS = { H1: 1, H2: 2, H3: 3, H4: 4, H5: 5, H6: 6 };
  const NAME_FROM_CONTENT = new Set(["link", "button", "heading", "option", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "cell", "columnheader", "rowheader", "treeitem", "checkbox", "radio", "switch", "tooltip", "generic"]);

  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit && explicit.trim()) return explicit.trim().split(/\s+/)[0];
    const tag = el.tagName;
    if (HEADINGS[tag]) return "heading";
    switch (tag) {
      case "A": case "AREA": return el.hasAttribute("href") ? "link" : null;
      case "BUTTON": case "SUMMARY": return "button";
      case "INPUT": {
        const type = (el.getAttribute("type") || "text").toLowerCase();
        if (type === "hidden") return null;
        if (["button", "submit", "reset", "image", "file", "color"].includes(type)) return "button";
        if (type === "checkbox") return el.getAttribute("switch") !== null ? "switch" : "checkbox";
        if (type === "radio") return "radio";
        if (type === "range") return "slider";
        if (type === "number") return "spinbutton";
        if (type === "search") return "searchbox";
        return el.list ? "combobox" : "textbox";
      }
      case "TEXTAREA": return "textbox";
      case "SELECT": return el.multiple || el.size > 1 ? "listbox" : "combobox";
      case "OPTION": return "option";
      case "IMG": return el.getAttribute("alt") === "" ? null : "img";
      case "SVG": return el.getAttribute("aria-label") ? "img" : null;
      case "NAV": return "navigation";
      case "MAIN": return "main";
      case "HEADER": return el.closest("article,aside,main,nav,section") ? null : "banner";
      case "FOOTER": return el.closest("article,aside,main,nav,section") ? null : "contentinfo";
      case "ASIDE": return "complementary";
      case "FORM": return "form";
      case "UL": case "OL": case "MENU": return "list";
      case "LI": return "listitem";
      case "TABLE": return "table";
      case "TR": return "row";
      case "TD": return "cell";
      case "TH": return el.getAttribute("scope") === "row" ? "rowheader" : "columnheader";
      case "DIALOG": return "dialog";
      case "P": return "paragraph";
      case "IFRAME": return "iframe";
      case "HR": return "separator";
      case "PROGRESS": return "progressbar";
      case "ARTICLE": return "article";
      case "SECTION": return el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") ? "region" : null;
      case "FIELDSET": return "group";
      case "BLOCKQUOTE": return "blockquote";
      case "CODE": case "PRE": return "code";
      case "LABEL": return null;
    }
    if (el.isContentEditable && el.getAttribute("contenteditable") !== null) return "textbox";
    if (el.tabIndex >= 0 && el.hasAttribute("tabindex")) return "generic";
    if (el.hasAttribute("onclick")) return "generic";
    try {
      if (getComputedStyle(el).cursor === "pointer" && (!el.parentElement || getComputedStyle(el.parentElement).cursor !== "pointer")) return "generic";
    } catch (error) {}
    return null;
  }

  function textOf(el) {
    return collapse(el.innerText !== undefined ? el.innerText : el.textContent);
  }

  function nameOf(el, role) {
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map(textOf).join(" ");
      if (text) return text;
    }
    const label = el.getAttribute("aria-label");
    if (label && label.trim()) return collapse(label);
    if (el.tagName === "IMG" || (el.tagName === "INPUT" && el.type === "image")) return collapse(el.getAttribute("alt") || el.getAttribute("title"));
    if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes(el.type)) return collapse(el.value || (el.type === "submit" ? "Submit" : el.type === "reset" ? "Reset" : ""));
    if (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)) {
      const labels = el.labels ? [...el.labels].map(textOf).join(" ") : "";
      return collapse(labels || el.getAttribute("placeholder") || el.getAttribute("title") || (el.type === "file" ? "Choose File" : ""));
    }
    if (role === "dialog" || role === "region" || role === "group" || role === "form" || role === "navigation") {
      const legend = el.tagName === "FIELDSET" ? el.querySelector("legend") : null;
      return collapse(legend ? textOf(legend) : el.getAttribute("title") || "");
    }
    if (NAME_FROM_CONTENT.has(role)) return cut(textOf(el), 200) || collapse(el.getAttribute("title"));
    return collapse(el.getAttribute("title"));
  }

  function hidden(el) {
    if (el.getAttribute("aria-hidden") === "true") return true;
    if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "NOSCRIPT" || el.tagName === "TEMPLATE") return true;
    if (typeof el.checkVisibility === "function") {
      if (!el.checkVisibility({ visibilityProperty: true })) {
        // display:contents has no box but shows its children.
        try { return getComputedStyle(el).display !== "contents"; } catch (error) { return true; }
      }
      return false;
    }
    const style = getComputedStyle(el);
    return style.display === "none" || style.visibility === "hidden";
  }

  function interactiveInside(el) {
    return !!el.querySelector("a[href],button,input,select,textarea,[role],[tabindex],[onclick],[contenteditable]");
  }

  function attributes(el, role) {
    const out = [];
    if (role === "heading") out.push("[level=" + (HEADINGS[el.tagName] || el.getAttribute("aria-level") || 2) + "]");
    if (role === "checkbox" || role === "radio" || role === "switch" || role === "menuitemcheckbox") {
      const checked = el.getAttribute("aria-checked");
      if (checked === "mixed") out.push("[checked=mixed]");
      else if (el.checked === true || checked === "true") out.push("[checked]");
    }
    if (el.disabled === true || el.getAttribute("aria-disabled") === "true") out.push("[disabled]");
    const expanded = el.getAttribute("aria-expanded");
    if (expanded === "true") out.push("[expanded]");
    if (el.tagName === "DETAILS" && el.open) out.push("[expanded]");
    if (el.getAttribute("aria-selected") === "true" || (el.tagName === "OPTION" && el.selected)) out.push("[selected]");
    if (el.getAttribute("aria-pressed") === "true") out.push("[pressed]");
    if (document.activeElement === el && el !== document.body) out.push("[active]");
    if (role === "link") {
      const href = el.getAttribute("href");
      if (href && !href.startsWith("javascript:") && !href.startsWith("data:")) out.push("[url=" + JSON.stringify(cut(href, 160)) + "]");
    }
    return out;
  }

  function valueOf(el, role) {
    if (role === "textbox" || role === "searchbox" || role === "spinbutton" || role === "combobox" || role === "slider") {
      if (el.tagName === "SELECT") return el.selectedOptions && el.selectedOptions[0] ? collapse(el.selectedOptions[0].label) : "";
      if (el.tagName === "INPUT" && el.type === "password") return el.value ? "••••" : "";
      if ("value" in el && typeof el.value === "string") return cut(el.value, 200);
      if (el.isContentEditable) return cut(textOf(el), 200);
    }
    return "";
  }

  function snapshot(generation) {
    state.generation = generation;
    state.refs = new Map();
    let counter = 0;
    let size = 0;
    let truncated = false;
    const lines = [];
    const push = (depth, line) => {
      if (truncated) return;
      const text = "  ".repeat(depth) + "- " + line;
      if (size + text.length + 1 > MAX_TREE) { truncated = true; return; }
      size += text.length + 1;
      lines.push(text);
    };
    const children = (node) => {
      const list = [];
      if (node.shadowRoot) list.push(...node.shadowRoot.childNodes);
      if (node.tagName === "SLOT" && node.assignedNodes) list.push(...node.assignedNodes());
      list.push(...node.childNodes);
      return list;
    };
    const walk = (node, depth) => {
      if (truncated) return;
      if (node.nodeType === 3) {
        const text = collapse(node.textContent);
        if (text) push(depth, "text: " + quote(text));
        return;
      }
      if (node.nodeType !== 1 && node.nodeType !== 11) return;
      if (node.nodeType === 1 && hidden(node)) return;
      const role = node.nodeType === 1 ? roleOf(node) : null;
      if (!role) {
        for (const child of children(node)) walk(child, depth);
        return;
      }
      const ref = "s" + state.generation + "e" + ++counter;
      state.refs.set(ref, node);
      const name = nameOf(node, role);
      const value = valueOf(node, role);
      const leaf = (NAME_FROM_CONTENT.has(role) && !interactiveInside(node)) || role === "img" || role === "textbox" || role === "searchbox" || role === "combobox" || role === "slider" || role === "spinbutton" || role === "separator" || role === "progressbar";
      if (role === "paragraph" && !interactiveInside(node)) {
        push(depth, "paragraph [ref=" + ref + "]: " + quote(textOf(node)));
        return;
      }
      const head = [role, name ? quote(name) : "", ...attributes(node, role), "[ref=" + ref + "]"].filter(Boolean).join(" ");
      if (leaf || role === "iframe") {
        push(depth, head + (value ? ": " + quote(value) : ""));
        return;
      }
      const before = lines.length;
      push(depth, head + ":");
      for (const child of children(node)) walk(child, depth + 1);
      // A container whose children all turned out empty reads as a leaf.
      if (lines.length === before + 1 && !truncated) lines[before] = lines[before].slice(0, -1);
    };
    if (document.body) walk(document.body, 0);
    if (truncated) lines.push("- text: \"… (page outline cut at 20 KB; use preview_evaluate to read more)\"");
    const body = document.body;
    return {
      url: location.href,
      title: document.title,
      loading: document.readyState !== "complete",
      visibleText: cut(body ? body.innerText || "" : "", MAX_TEXT),
      tree: lines.join("\n"),
    };
  }

  function matchesRole(el, role, name) {
    if (roleOf(el) !== role) return false;
    if (name === undefined) return true;
    return nameOf(el, role) === name;
  }

  function all(root) {
    const out = [];
    const visit = (node) => {
      for (const child of node.children || []) {
        out.push(child);
        if (child.shadowRoot) visit(child.shadowRoot);
        visit(child);
      }
    };
    visit(root);
    return out;
  }

  function resolveAll(locator, selector) {
    if (selector) return [...document.querySelectorAll(selector)];
    const text = String(locator || "").trim();
    const ref = /^aria-ref\s*=\s*(\S+)$/.exec(text);
    if (ref) {
      const el = state.refs.get(ref[1]);
      if (!el) {
        const from = /^s(\d+)e\d+$/.exec(ref[1]);
        if (from && state.generation !== 0 && Number(from[1]) < state.generation) throw new Error("Ref " + ref[1] + " is from an older preview_snapshot. Take a new one.");
        throw new Error("No element for ref " + ref[1] + ": refs end when the page navigates. Take a new preview_snapshot.");
      }
      if (!el.isConnected) throw new Error("The element of ref " + ref[1] + " left the page. Take a new preview_snapshot.");
      return [el];
    }
    if (text.startsWith("css=")) return [...document.querySelectorAll(text.slice(4))];
    if (text.startsWith("xpath=") || text.startsWith("//")) {
      const path = text.startsWith("xpath=") ? text.slice(6) : text;
      const found = document.evaluate(path, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      const out = [];
      for (let i = 0; i < found.snapshotLength; i++) if (found.snapshotItem(i).nodeType === 1) out.push(found.snapshotItem(i));
      return out;
    }
    if (text.startsWith("text=")) {
      let wanted = text.slice(5).trim();
      const exact = /^".*"$/.test(wanted) || /^'.*'$/.test(wanted);
      if (exact) wanted = wanted.slice(1, -1);
      const match = (el) => {
        const own = textOf(el);
        return exact ? own === wanted : own.toLowerCase().includes(wanted.toLowerCase());
      };
      // The innermost elements that match.
      return all(document.body).filter((el) => !hidden(el) && match(el) && ![...el.children].some(match));
    }
    const role = /^role=([a-z]+)(?:\[name=(?:"([^"]*)"|'([^']*)')\])?$/.exec(text);
    if (role) return all(document.body).filter((el) => matchesRole(el, role[1], role[2] !== undefined ? role[2] : role[3]));
    try {
      return [...document.querySelectorAll(text)];
    } catch (error) {
      throw new Error("Unknown locator " + JSON.stringify(text) + ". Use aria-ref=<ref> from preview_snapshot, css=, text=, role= or xpath=.");
    }
  }

  function first(locator, selector) {
    const found = resolveAll(locator, selector);
    if (found.length === 0) return null;
    return found.find((el) => !hidden(el)) || found[0];
  }

  function point(locator, selector) {
    const el = first(locator, selector);
    if (!el) return { missing: true };
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rects = [...el.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
    if (rects.length === 0) return { hidden: true };
    const rect = rects[0];
    const x = Math.min(Math.max(rect.left + rect.width / 2, 0), innerWidth - 1);
    const y = Math.min(Math.max(rect.top + rect.height / 2, 0), innerHeight - 1);
    if (el.disabled === true) return { disabled: true };
    return { x, y };
  }

  function focusField(locator, selector, clear) {
    let el = locator || selector ? first(locator, selector) : document.activeElement;
    if (!el) return { missing: true };
    if (el === document.body || el === document.documentElement) throw new Error("No field is focused. Pass a locator, or click a field first.");
    el.scrollIntoView({ block: "center", behavior: "instant" });
    el.focus();
    const field = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    if (clear) {
      if (field) el.select();
      else if (el.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } else if (field) {
      try { el.setSelectionRange(el.value.length, el.value.length); } catch (error) {}
    }
    return { ok: true, empty: field ? el.value === "" : textOf(el) === "" };
  }

  function select(locator, selector, values) {
    const el = first(locator, selector);
    if (!el) return { missing: true };
    if (el.tagName !== "SELECT") throw new Error("select works on a native <select>. For a custom dropdown, click it open, then click the option.");
    if (!el.multiple && values.length > 1) throw new Error("This <select> takes one value.");
    const options = [...el.options];
    for (const value of values) {
      if (!options.some((option) => option.value === value || collapse(option.label) === value)) throw new Error("No option " + JSON.stringify(value) + " in this <select>.");
    }
    for (const option of options) option.selected = values.some((value) => option.value === value || collapse(option.label) === value);
    if (values.length === 0) el.selectedIndex = -1;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { selected: options.filter((option) => option.selected).map((option) => option.value) };
  }

  function check(condition) {
    if (condition.urlIncludes && !location.href.includes(condition.urlIncludes)) return false;
    if (condition.text && !(document.body ? document.body.innerText || "" : "").includes(condition.text)) return false;
    if (condition.locator || condition.selector) {
      const found = resolveAll(condition.locator, condition.selector);
      if (!found.some((el) => !hidden(el))) return false;
    }
    return true;
  }

  const api = { snapshot, first, point, focusField, select, check, readyState: () => document.readyState };
  Object.defineProperty(window, KEY, { value: api, configurable: true });
  return api;
}`;
