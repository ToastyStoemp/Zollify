import { createRenderer, defineComponent, h, type App, type Component } from 'vue';

/**
 * A renderer onto plain objects, for tests that need a real component
 * lifetime (mount, update, unmount) without a DOM library: the till's tests
 * run in Node and the repo carries no jsdom/happy-dom.
 */
export interface FakeNode {
  tag: string;
  text: string;
  props: Record<string, unknown>;
  children: FakeNode[];
  parent: FakeNode | null;
}

// The few element methods Vue's own directives (v-model) and focus handling reach for.
const elementLike = { addEventListener: () => undefined, removeEventListener: () => undefined, focus: () => undefined, querySelector: () => null, getRootNode: () => ({ activeElement: null }) };
const node = (tag: string, text = ''): FakeNode => ({ tag, text, props: {}, children: [], parent: null, ...elementLike });

const { createApp } = createRenderer<FakeNode, FakeNode>({
  createElement: (tag) => node(tag),
  createText: (text) => node('#text', text),
  createComment: (text) => node('#comment', text),
  setText: (n, text) => void (n.text = text),
  setElementText: (n, text) => {
    n.children = [];
    n.text = text;
  },
  insert(child, parent, anchor) {
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1);
    const at = anchor ? parent.children.indexOf(anchor) : -1;
    if (at < 0) parent.children.push(child);
    else parent.children.splice(at, 0, child);
    child.parent = parent;
  },
  remove(child) {
    if (!child.parent) return;
    child.parent.children.splice(child.parent.children.indexOf(child), 1);
    child.parent = null;
  },
  parentNode: (n) => n.parent,
  nextSibling: (n) => (n.parent ? (n.parent.children[n.parent.children.indexOf(n) + 1] ?? null) : null),
  patchProp: (n, key, _prev, next) => void (n.props[key] = next),
});

export interface Mounted {
  root: FakeNode;
  unmount: () => void;
}

/** Mounts a component (with props) onto a fake root. */
export function mount(component: Component, props: Record<string, unknown> = {}, provide: Record<symbol | string, unknown> = {}, configure?: (app: App<FakeNode>) => void): Mounted {
  const app = createApp(component, props);
  configure?.(app);
  // A link draws its content; nothing here navigates.
  app.component('RouterLink', defineComponent((_props, { slots }) => () => h('a', slots.default?.())));
  for (const key of Reflect.ownKeys(provide)) app.provide(key as symbol, provide[key as symbol]);
  const root = node('root');
  app.mount(root);
  return { root, unmount: () => app.unmount() };
}

/** Runs `setup` inside a mounted component and hands back what it returned, so a composable gets a real component lifetime. */
export function withSetup<T>(setup: () => T): { result: T; unmount: () => void } {
  let result!: T;
  const { unmount } = mount(defineComponent({ setup: () => ((result = setup()), () => h('div')) }));
  return { result, unmount };
}

/** Every node under `n`, depth first. */
export function all(n: FakeNode): FakeNode[] {
  return [n, ...n.children.flatMap(all)];
}

/** The text a node shows. */
export function textOf(n: FakeNode): string {
  return n.text + n.children.map(textOf).join('');
}
