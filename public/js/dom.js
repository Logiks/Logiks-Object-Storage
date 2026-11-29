// DOM building. Everything is created as elements and text nodes; no markup is
// ever parsed from strings, so user data cannot become HTML.
const apply = (node, props, children) => {
  for (const [name, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name === 'class') node.setAttribute('class', value);
    else if (name === 'value' || name === 'checked') node[name] = value;
    else node.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  // A select's value can only be set once its options exist.
  if (props && 'value' in props && node.tagName === 'SELECT') node.value = props.value;
  return node;
};
export const h = (tag, props, ...children) => apply(document.createElement(tag), props, children);
export const s = (tag, props, ...children) => apply(document.createElementNS('http://www.w3.org/2000/svg', tag), props, children);
