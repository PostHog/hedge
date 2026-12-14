import { Window, type Element, type Node } from "happy-dom";

const opened: Window[] = [];

export function parsePage(html: string, url: string, colorScheme: "light" | "dark" = "light") {
  const window = new Window({ url, settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, device: { prefersColorScheme: colorScheme } } });
  opened.push(window);
  window.document.write(html);
  return window;
}

export const closePages = async () => {
  await Promise.all(opened.splice(0).map((window) => window.happyDOM.close()));
};

const unread = new Set(["SCRIPT", "STYLE", "svg"]);
const textNodesOf = (node: Node): Node[] => (node.nodeType === node.TEXT_NODE ? [node] : unread.has(node.nodeName) ? [] : [...node.childNodes].flatMap(textNodesOf));
const joined = (nodes: Node[]) => nodes.map((node) => node.textContent).join(" ").replace(/\s+/g, " ").trim();

export const readText = (node: Node) => joined(textNodesOf(node));

export const textBetween = (root: Element, from: Element, to?: Element) =>
  joined(textNodesOf(root).filter((node) => !from.contains(node) && from.compareDocumentPosition(node) & node.DOCUMENT_POSITION_FOLLOWING && (!to || to.compareDocumentPosition(node) & node.DOCUMENT_POSITION_PRECEDING)));

export function isShown(window: Window, element: Element) {
  for (let node: Element | null = element; node; node = node.parentElement) {
    const style = window.getComputedStyle(node);
    if (node.hasAttribute("hidden") || style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}
