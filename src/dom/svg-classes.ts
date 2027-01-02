// Classes of SVG elements: tag name -> class, class -> the class it extends (SVGElement when not listed)

const ODD: Record<string, string> = { svg: 'SVG', tspan: 'TSpan', mpath: 'MPath' };
const classOf = (tag: string) => `SVG${ODD[tag] ?? (tag.startsWith('fe') ? `FE${tag.slice(2)}` : tag[0].toUpperCase() + tag.slice(1))}Element`;

const FAMILIES: Record<string, string> = {
  SVGGraphicsElement: 'a defs foreignObject g image svg switch symbol use',
  SVGGeometryElement: 'circle ellipse line path polygon polyline rect',
  SVGTextPositioningElement: 'text tspan',
  SVGTextContentElement: 'textPath',
  SVGGradientElement: 'linearGradient radialGradient',
  SVGAnimationElement: 'animate animateMotion animateTransform set',
  SVGComponentTransferFunctionElement: 'feFuncA feFuncB feFuncG feFuncR',
  SVGElement: `clipPath desc feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood
    feGaussianBlur feImage feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence filter marker mask metadata mpath pattern
    script stop style title view`,
};

export const SVG_CLASSES = new Map<string, string>();
export const SVG_PARENTS: Record<string, string> = {
  SVGGraphicsElement: 'SVGElement', SVGGradientElement: 'SVGElement', SVGAnimationElement: 'SVGElement', SVGComponentTransferFunctionElement: 'SVGElement',
  SVGGeometryElement: 'SVGGraphicsElement', SVGTextContentElement: 'SVGGraphicsElement', SVGTextPositioningElement: 'SVGTextContentElement',
};
for (const [parent, tags] of Object.entries(FAMILIES)) for (const tag of tags.split(/\s+/)) { SVG_CLASSES.set(tag, classOf(tag)); SVG_PARENTS[classOf(tag)] = parent; }

// Whether an SVG element with this name is an instance of a class
export function isSvgClass(tag: string, name: string): boolean {
  for (let cls: string | undefined = SVG_CLASSES.get(tag); cls; cls = SVG_PARENTS[cls]) if (cls === name) return true;
  return false;
}
