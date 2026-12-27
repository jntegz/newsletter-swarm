// A small DOM, enough for React to mount a component in Vitest's node environment, so a test can
// type, click, unmount and see effects run (./mount.ts). renderToStaticMarkup never runs effects,
// and a bug in one (a save on every render, a guard that forgets to let go) is invisible to it. It
// lays nothing out and parses no HTML. Import it first, for its side effect: React, the router and
// the query client all look for a window as they load.

type Listener = ((event: FakeEvent) => void) | { handleEvent: (event: FakeEvent) => void };

export class FakeEvent {
  target: FakeNode | FakeWindow | null = null;
  currentTarget: unknown = null;
  defaultPrevented = false;
  cancelBubble = false;
  returnValue: unknown = undefined;
  eventPhase = 0;
  isTrusted = true;
  timeStamp = Date.now();
  constructor(
    readonly type: string,
    init: Record<string, unknown> = {},
  ) {
    Object.assign(this, { bubbles: true, cancelable: true, button: 0, detail: 0 }, init);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.cancelBubble = true;
  }
  stopImmediatePropagation() {
    this.cancelBubble = true;
  }
}

/** Something that takes listeners: a node or the window. */
class Target {
  #listeners: { type: string; listener: Listener; capture: boolean }[] = [];

  addEventListener(type: string, listener: Listener | null, options?: unknown) {
    const capture = isCapture(options);
    const known = this.#listeners.some(
      (l) => l.type === type && l.listener === listener && l.capture === capture,
    );
    if (listener && !known) this.#listeners.push({ type, listener, capture });
  }
  removeEventListener(type: string, listener: Listener | null, options?: unknown) {
    const capture = isCapture(options);
    this.#listeners = this.#listeners.filter(
      (l) => !(l.type === type && l.listener === listener && l.capture === capture),
    );
  }
  hear(event: FakeEvent, capture: boolean) {
    event.currentTarget = this;
    for (const l of [...this.#listeners]) {
      if (l.type !== event.type || l.capture !== capture) continue;
      if (typeof l.listener === 'function') l.listener.call(this, event);
      else l.listener.handleEvent(event);
    }
  }
  dispatchEvent(event: FakeEvent): boolean {
    event.target ??= this as unknown as FakeWindow;
    this.hear(event, true);
    this.hear(event, false);
    return !event.defaultPrevented;
  }
}

const isCapture = (options: unknown) =>
  options === true ||
  (typeof options === 'object' && !!(options as { capture?: boolean })?.capture);

export class FakeNode extends Target {
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly ownerDocument: FakeDocument | null,
  ) {
    super();
  }
  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): FakeNode | null {
    const all = this.parentNode?.childNodes ?? [];
    return all[all.indexOf(this) + 1] ?? null;
  }
  get isConnected(): boolean {
    return this.getRootNode() === this.ownerDocument;
  }
  getRootNode(): FakeNode {
    return this.parentNode ? this.parentNode.getRootNode() : this;
  }
  contains(node: FakeNode | null): boolean {
    return !!node && (node === this || this.contains(node.parentNode));
  }
  appendChild<T extends FakeNode>(node: T): T {
    return this.insertBefore(node, null);
  }
  insertBefore<T extends FakeNode>(node: T, before: FakeNode | null): T {
    node.parentNode?.removeChild(node);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild<T extends FakeNode>(node: T): T {
    this.childNodes = this.childNodes.filter((child) => child !== node);
    node.parentNode = null;
    return node;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(text: string) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (text) this.appendChild(new FakeText(text, this.ownerDocument));
  }
  /** Down through the parents (capture), then back up (bubble), then the window. */
  override dispatchEvent(event: FakeEvent): boolean {
    event.target ??= this;
    const path: Target[] = [this];
    for (let node = this.parentNode; node; node = node.parentNode) path.push(node);
    path.push(win);
    for (const node of [...path].reverse()) {
      if (event.cancelBubble) break;
      node.hear(event, true);
    }
    for (const node of (event as { bubbles?: boolean }).bubbles === false ? [this] : path) {
      if (event.cancelBubble) break;
      node.hear(event, false);
    }
    return !event.defaultPrevented;
  }
}

class FakeText extends FakeNode {
  nodeValue: string;
  constructor(text: string, doc: FakeDocument | null) {
    super(3, '#text', doc);
    this.nodeValue = text;
  }
  override get textContent() {
    return this.nodeValue;
  }
  override set textContent(text: string) {
    this.nodeValue = text;
  }
  get data() {
    return this.nodeValue;
  }
  set data(text: string) {
    this.nodeValue = text;
  }
}

export class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, unknown> = {
    setProperty(this: Record<string, unknown>, name: string, value: string) {
      this[name] = value;
    },
    removeProperty(this: Record<string, unknown>, name: string) {
      delete this[name];
    },
  };
  innerHTML = '';
  open = false;
  scrollHeight = 0;
  clientHeight = 0;
  selected = false;
  defaultValue = '';
  /** null until something sets it: a field shows its default value till then. */
  #value: string | null = null;
  #checked = false;

  constructor(
    name: string,
    readonly namespaceURI: string,
    doc: FakeDocument,
  ) {
    super(1, namespaceURI.endsWith('xhtml') ? name.toUpperCase() : name, doc);
    this.tagName = this.nodeName;
  }
  // React watches these two through the class's own accessors, as it does in a browser.
  get value() {
    return this.#value ?? this.defaultValue;
  }
  set value(value: string) {
    this.#value = String(value);
  }
  get checked() {
    return this.#checked;
  }
  set checked(checked: boolean) {
    this.#checked = checked;
  }
  get id() {
    return this.getAttribute('id') ?? '';
  }
  get disabled() {
    return this.hasAttribute('disabled');
  }
  get type() {
    return this.getAttribute('type') ?? (this.tagName === 'INPUT' ? 'text' : '');
  }
  set type(type: string) {
    this.setAttribute('type', type);
  }
  get children() {
    return this.childNodes.filter((node) => node instanceof FakeElement);
  }
  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  get lastElementChild(): FakeElement | null {
    return this.children[this.children.length - 1] ?? null;
  }
  get options() {
    return this.all((el) => el.tagName === 'OPTION');
  }
  // An HTML element's attribute names have no case: React sets autoComplete, for one.
  getAttribute(name: string) {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name.toLowerCase(), String(value));
  }
  removeAttribute(name: string) {
    this.attributes.delete(name.toLowerCase());
  }
  hasAttribute(name: string) {
    return this.attributes.has(name.toLowerCase());
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
  }
  scrollIntoView() {}
  focus() {
    const doc = this.ownerDocument;
    if (!doc || doc.activeElement === this) return;
    doc.activeElement = this;
    this.dispatchEvent(new FakeEvent('focusin'));
  }
  blur() {
    if (this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  select() {}
  setSelectionRange() {}
  // The native <dialog>.
  showModal() {
    this.open = true;
    this.setAttribute('open', '');
  }
  close() {
    if (!this.open) return;
    this.open = false;
    this.removeAttribute('open');
    this.dispatchEvent(new FakeEvent('close', { bubbles: false }));
  }
  /** Every element inside that passes the test, in document order. */
  all(test: (el: FakeElement) => boolean): FakeElement[] {
    return this.children.flatMap((el) => [...(test(el) ? [el] : []), ...el.all(test)]);
  }
  /** Only plain tag names, ids and [attribute]s: "button, a[href], #main". */
  querySelectorAll(selector: string): FakeElement[] {
    const tests = selector.split(',').map((part) => {
      const bare = part.replace(/:not\([^)]*\)/g, '').trim();
      const [, tag, id, attr] =
        /^([a-z0-9]*)(?:#([\w-]+))?(?:\[([\w-]+)[^\]]*\])?/i.exec(bare) ?? [];
      return (el: FakeElement) =>
        (!tag || el.tagName === tag.toUpperCase()) &&
        (!id || el.id === id) &&
        (!attr || el.hasAttribute(attr)) &&
        !(part.includes(':not([disabled])') && el.disabled);
    });
    return this.all((el) => tests.some((test) => test(el)));
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  closest(): null {
    return null;
  }
}

class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly head: FakeElement;
  readonly body: FakeElement;
  activeElement: FakeElement;
  title = '';
  visibilityState = 'visible';
  readyState = 'complete';
  cookie = '';
  /** React asks whether the document knows this event before it listens for typing. */
  oninput = null;
  constructor() {
    super(9, '#document', null);
    this.documentElement = this.appendChild(this.createElement('html'));
    this.head = this.documentElement.appendChild(this.createElement('head'));
    this.body = this.documentElement.appendChild(this.createElement('body'));
    this.activeElement = this.body;
  }
  get defaultView() {
    return win;
  }
  hasFocus() {
    return true;
  }
  createElement(name: string) {
    return new FakeElement(name, 'http://www.w3.org/1999/xhtml', this);
  }
  createElementNS(namespace: string, name: string) {
    return new FakeElement(name, namespace, this);
  }
  createTextNode(text: string) {
    return new FakeText(text, this);
  }
  createComment(text: string) {
    return new FakeText(text, this);
  }
  getElementById(id: string) {
    return (id && this.documentElement.all((el) => el.id === id)[0]) || null;
  }
  querySelector(selector: string) {
    return this.documentElement.querySelector(selector);
  }
  querySelectorAll(selector: string) {
    return this.documentElement.querySelectorAll(selector);
  }
}

class FakeStorage {
  #items = new Map<string, string>();
  getItem(key: string) {
    return this.#items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.#items.set(key, String(value));
  }
  removeItem(key: string) {
    this.#items.delete(key);
  }
  clear() {
    this.#items.clear();
  }
}

class FakeWindow extends Target {
  location = {
    href: 'http://localhost/',
    origin: 'http://localhost',
    protocol: 'http:',
    host: 'localhost',
    pathname: '/',
    search: '',
    hash: '',
    reload() {},
    assign() {},
  };
  localStorage = new FakeStorage();
  sessionStorage = new FakeStorage();
  HTMLIFrameElement = class {};
  getSelection() {
    return null;
  }
  scrollTo() {}
  matchMedia() {
    return { matches: false, addEventListener() {}, removeEventListener() {} };
  }
}

export const win = new FakeWindow();
export const doc = new FakeDocument();

class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const frame = (run: (time: number) => void) => setTimeout(() => run(Date.now()), 0);
Object.assign(win, { document: doc, navigator: { userAgent: 'node', platform: 'node' } });
for (const [name, value] of Object.entries({
  window: win,
  self: win,
  document: doc,
  location: win.location,
  localStorage: win.localStorage,
  sessionStorage: win.sessionStorage,
  requestAnimationFrame: frame,
  cancelAnimationFrame: clearTimeout,
  scrollTo: () => {},
  ResizeObserver: Observer,
  IntersectionObserver: Observer,
  MutationObserver: Observer,
  HTMLElement: FakeElement,
  Element: FakeElement,
  Node: FakeNode,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  if (!(name in win)) Object.assign(win, { [name]: value });
}
// Code that calls window.setTimeout or window.fetch gets whatever the test has put on the global.
for (const name of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'fetch']) {
  Object.defineProperty(win, name, {
    get: () => (globalThis as unknown as Record<string, unknown>)[name],
    set: (value) => Object.assign(globalThis, { [name]: value }),
    configurable: true,
  });
}
