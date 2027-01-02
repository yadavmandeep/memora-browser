import { parseValues, splitTokens, type Token } from './css-syntax.js';
import { WIDE, joinWords, matchAll, matchSome, writeToken } from './css-grammar.js';

// The CSS properties of current browsers: what values they take, their initial values, and how shorthands divide.

export interface Property { name: string; initial: string; syntax: string; inherited: boolean; colors: boolean }

const LP = '<length-percentage>', LPP = '<length-percentage+>';
const SPACING = `normal | <length-percentage>`;
// name; initial value; syntax. `*`: inherited
const TABLE = `
*accent-color; auto; auto | <color>
align-content; normal; normal | <baseline> | <content-distribution> | [ unsafe | safe ]? <content-position>
align-items; normal; normal | stretch | <baseline> | anchor-center | [ unsafe | safe ]? <self-position>
align-self; auto; auto | normal | stretch | <baseline> | anchor-center | [ unsafe | safe ]? <self-position>
alignment-baseline; baseline; auto | text-bottom | text-top | baseline | before-edge | text-before-edge | middle | central | after-edge | text-after-edge | ideographic | alphabetic | hanging | mathematical
anchor-name; none; none | <dashed-ident>#
anchor-scope; none; none | all | <dashed-ident>#
animation-composition; replace; [ replace | add | accumulate ]#
animation-delay; 0s; <time>#
animation-direction; normal; [ normal | reverse | alternate | alternate-reverse ]#
animation-duration; 0s; [ auto | <time+> ]#
animation-fill-mode; none; [ none | forwards | backwards | both ]#
animation-iteration-count; 1; [ infinite | <number+> ]#
animation-name; none; [ none | <string> | <custom-ident> ]#
animation-play-state; running; [ running | paused ]#
animation-range-end; normal; <timeline-range>#
animation-range-start; normal; <timeline-range>#
animation-timeline; auto; [ auto | none | <dashed-ident> | <timeline-call> ]#
animation-timing-function; ease; <easing>#
app-region; none; none | drag | no-drag
appearance; none; none | auto | button | checkbox | listbox | menulist | menulist-button | meter | progress-bar | radio | searchfield | textarea | textfield | base-select | base
aspect-ratio; auto; auto || <ratio>
backdrop-filter; none; none | <filter-one>+
backface-visibility; visible; visible | hidden
background-attachment; scroll; [ scroll | fixed | local ]#
background-blend-mode; normal; [ normal | multiply | screen | overlay | darken | lighten | color-dodge | color-burn | hard-light | soft-light | difference | exclusion | hue | saturation | color | luminosity ]#
background-clip; border-box; [ <visual> | text | border-area ]#
background-color; transparent; <color>
background-image; none; [ none | <image> ]#
background-origin; padding-box; <visual>#
background-position-x; 0%; <x-side>#
background-position-y; 0%; <y-side>#
background-repeat; repeat; <repeat-style>#
background-size; auto; <bg-size>#
baseline-shift; 0px; baseline | top | center | bottom | sub | super | ${LP}
baseline-source; auto; auto | first | last
block-size; auto; <auto-size>
border-block-end-color; currentcolor; <color>
border-block-end-style; none; <line-style>
border-block-end-width; medium; <line-width>
border-block-start-color; currentcolor; <color>
border-block-start-style; none; <line-style>
border-block-start-width; medium; <line-width>
border-bottom-color; currentcolor; <color>
border-bottom-left-radius; 0px; ${LPP}{1,2}
border-bottom-right-radius; 0px; ${LPP}{1,2}
border-bottom-style; none; <line-style>
border-bottom-width; medium; <line-width>
*border-collapse; separate; collapse | separate
border-end-end-radius; 0px; ${LPP}{1,2}
border-end-start-radius; 0px; ${LPP}{1,2}
border-image-outset; 0; [ <number+> | <length+> ]{1,4}
border-image-repeat; stretch; [ stretch | repeat | round | space ]{1,2}
border-image-slice; 100%; <number-percentage+>{1,4} && fill?
border-image-source; none; none | <image>
border-image-width; 1; [ ${LPP} | <number+> | auto ]{1,4}
border-inline-end-color; currentcolor; <color>
border-inline-end-style; none; <line-style>
border-inline-end-width; medium; <line-width>
border-inline-start-color; currentcolor; <color>
border-inline-start-style; none; <line-style>
border-inline-start-width; medium; <line-width>
border-left-color; currentcolor; <color>
border-left-style; none; <line-style>
border-left-width; medium; <line-width>
border-right-color; currentcolor; <color>
border-right-style; none; <line-style>
border-right-width; medium; <line-width>
*border-spacing; 0px; <length+>{1,2}
border-start-end-radius; 0px; ${LPP}{1,2}
border-start-start-radius; 0px; ${LPP}{1,2}
border-top-color; currentcolor; <color>
border-top-left-radius; 0px; ${LPP}{1,2}
border-top-right-radius; 0px; ${LPP}{1,2}
border-top-style; none; <line-style>
border-top-width; medium; <line-width>
bottom; auto; auto | ${LP} | <anchor-call>
box-decoration-break; slice; slice | clone
box-shadow; none; none | <shadow>#
box-sizing; content-box; content-box | border-box
break-after; auto; auto | avoid | always | all | avoid-page | page | left | right | recto | verso | avoid-column | column
break-before; auto; auto | avoid | always | all | avoid-page | page | left | right | recto | verso | avoid-column | column
break-inside; auto; auto | avoid | avoid-page | avoid-column
buffered-rendering; auto; auto | dynamic | static
*caption-side; top; top | bottom | left | right
*caret-animation; auto; auto | manual
*caret-color; auto; auto | <color>
*caret-shape; auto; auto | bar | block | underscore
clear; none; none | left | right | both | inline-start | inline-end
clip; auto; auto | <rect-call>
clip-path; none; none | <url> | [ <shape> || <mask-box> ]
*clip-rule; nonzero; nonzero | evenodd
*color; canvastext; <color>
*color-interpolation; sRGB; auto | srgb | linearrgb
*color-interpolation-filters; linearRGB; auto | srgb | linearrgb
*color-rendering; auto; auto | optimizespeed | optimizequality
*color-scheme; normal; normal | [ light | dark | <custom-ident> ]+ && only?
column-count; auto; auto | <integer+>
column-fill; balance; balance | auto
column-gap; normal; normal | ${LPP}
column-rule-color; currentcolor; <color>
column-rule-style; none; <line-style>
column-rule-width; medium; <line-width>
column-span; none; none | all
column-width; auto; auto | <length+>
contain; none; none | strict | content | [ [ size | inline-size ] || layout || style || paint ]
contain-intrinsic-block-size; none; auto? [ none | <length+> ]
contain-intrinsic-height; none; auto? [ none | <length+> ]
contain-intrinsic-inline-size; none; auto? [ none | <length+> ]
contain-intrinsic-width; none; auto? [ none | <length+> ]
container-name; none; none | <custom-ident>+
container-type; normal; normal | [ [ size | inline-size ] || scroll-state ]
content; normal; normal | none | <content-item>+ [ / [ <string> | <content-call> ]+ ]?
content-visibility; visible; visible | auto | hidden
corner-bottom-left-shape; round; round | scoop | bevel | notch | square | squircle
corner-bottom-right-shape; round; round | scoop | bevel | notch | square | squircle
corner-top-left-shape; round; round | scoop | bevel | notch | square | squircle
corner-top-right-shape; round; round | scoop | bevel | notch | square | squircle
counter-increment; none; none | <counter-one>+
counter-reset; none; none | <counter-one>+
counter-set; none; none | <counter-one>+
*cursor; auto; [ <image> [ <number>{2} ]? , ]* [ auto | default | none | context-menu | help | pointer | progress | wait | cell | crosshair | text | vertical-text | alias | copy | move | no-drop | not-allowed | grab | grabbing | e-resize | n-resize | ne-resize | nw-resize | s-resize | se-resize | sw-resize | w-resize | ew-resize | ns-resize | nesw-resize | nwse-resize | col-resize | row-resize | all-scroll | zoom-in | zoom-out | -webkit-grab | -webkit-grabbing | -webkit-zoom-in | -webkit-zoom-out ]
cx; 0px; ${LP}
cy; 0px; ${LP}
d; none; none | <shape>
*direction; ltr; ltr | rtl
display; inline; [ block | inline ] && [ flow-root | flex | grid | table ] | none | inline | block | flow | list-item | contents | flow-root | flex | grid | table | inline-block | inline-flex | inline-grid | inline-table | table-row-group | table-header-group | table-footer-group | table-row | table-cell | table-column-group | table-column | table-caption | ruby | ruby-text | block ruby | math | -webkit-box | -webkit-inline-box | -webkit-flex | -webkit-inline-flex | [ block | inline ] flow | [ flow | flow-root ]? && list-item
dominant-baseline; auto; auto | alphabetic | central | hanging | ideographic | mathematical | middle | text-after-edge | text-before-edge | use-script | no-change | reset-size
dynamic-range-limit; no-limit; standard | no-limit | constrained
*empty-cells; show; show | hide
field-sizing; fixed; fixed | content
*fill; rgb(0, 0, 0); none | <color> | context-fill | context-stroke | <url> [ none | <color> ]?
*fill-opacity; 1; <number-percentage>
*fill-rule; nonzero; nonzero | evenodd
filter; none; none | <filter-one>+
flex-basis; auto; content | <auto-size>
flex-direction; row; row | row-reverse | column | column-reverse
flex-grow; 0; <number+>
flex-shrink; 1; <number+>
flex-wrap; nowrap; nowrap | wrap | wrap-reverse
float; none; none | left | right | inline-start | inline-end
flood-color; rgb(0, 0, 0); <color>
flood-opacity; 1; <number-percentage>
*font-family; "Times New Roman"; <family-name>#
*font-feature-settings; normal; normal | [ <string> [ <integer> | on | off ]? ]#
*font-kerning; auto; auto | normal | none
*font-language-override; normal; normal | <string>
*font-optical-sizing; auto; auto | none
*font-palette; normal; normal | light | dark | <dashed-ident> | <palette-call>
*font-size; medium; xx-small | x-small | small | medium | large | x-large | xx-large | xxx-large | larger | smaller | math | -webkit-xxx-large | ${LPP}
*font-size-adjust; none; none | [ ex-height | cap-height | ch-width | ic-width | ic-height ]? [ from-font | <number+> ]
*font-stretch; normal; normal | ultra-condensed | extra-condensed | condensed | semi-condensed | semi-expanded | expanded | extra-expanded | ultra-expanded | <percentage+>
*font-style; normal; normal | italic | oblique <angle>?
*font-synthesis-small-caps; auto; auto | none
*font-synthesis-style; auto; auto | none | oblique-only
*font-synthesis-weight; auto; auto | none
*font-variant-alternates; normal; normal | [ historical-forms || <variant-call>+ ]
*font-variant-caps; normal; normal | small-caps | all-small-caps | petite-caps | all-petite-caps | unicase | titling-caps
*font-variant-east-asian; normal; normal | [ [ jis78 | jis83 | jis90 | jis04 | simplified | traditional ] || [ full-width | proportional-width ] || ruby ]
*font-variant-emoji; normal; normal | text | emoji | unicode
*font-variant-ligatures; normal; normal | none | [ [ common-ligatures | no-common-ligatures ] || [ discretionary-ligatures | no-discretionary-ligatures ] || [ historical-ligatures | no-historical-ligatures ] || [ contextual | no-contextual ] ]
*font-variant-numeric; normal; normal | [ [ lining-nums | oldstyle-nums ] || [ proportional-nums | tabular-nums ] || [ diagonal-fractions | stacked-fractions ] || ordinal || slashed-zero ]
*font-variant-position; normal; normal | sub | super
*font-variation-settings; normal; normal | [ <string> <number> ]#
*font-weight; normal; <font-weight-value>
*forced-color-adjust; auto; auto | none | preserve-parent-color
grid-auto-columns; auto; <track-size>+
grid-auto-flow; row; [ row | column ] || dense
grid-auto-rows; auto; <track-size>+
grid-column-end; auto; <grid-line>
grid-column-start; auto; <grid-line>
grid-row-end; auto; <grid-line>
grid-row-start; auto; <grid-line>
grid-template-areas; none; none | <string>+
grid-template-columns; none; none | <track-list> | subgrid <line-names>*
grid-template-rows; none; none | <track-list> | subgrid <line-names>*
height; auto; <auto-size>
*hyphenate-character; auto; auto | <string>
*hyphenate-limit-chars; auto; [ auto | <integer+> ]{1,3}
*hyphens; manual; none | manual | auto
*image-orientation; from-image; none | from-image
*image-rendering; auto; auto | crisp-edges | pixelated | smooth | -webkit-optimize-contrast | -webkit-crisp-edges
initial-letter; normal; normal | <number+> <integer+>?
inline-size; auto; <auto-size>
inset-block-end; auto; auto | ${LP} | <anchor-call>
inset-block-start; auto; auto | ${LP} | <anchor-call>
inset-inline-end; auto; auto | ${LP} | <anchor-call>
inset-inline-start; auto; auto | ${LP} | <anchor-call>
*interactivity; auto; auto | inert
interpolate-size; numeric-only; numeric-only | allow-keywords
isolation; auto; auto | isolate
justify-content; normal; normal | <content-distribution> | [ unsafe | safe ]? [ <content-position> | left | right ]
justify-items; normal; normal | stretch | <baseline> | anchor-center | [ unsafe | safe ]? [ <self-position> | left | right ] | legacy && [ left | right | center ]?
justify-self; auto; auto | normal | stretch | <baseline> | anchor-center | [ unsafe | safe ]? [ <self-position> | left | right ]
left; auto; auto | ${LP} | <anchor-call>
*letter-spacing; normal; ${SPACING}
lighting-color; rgb(255, 255, 255); <color>
*line-break; auto; auto | loose | normal | strict | anywhere | after-white-space
*line-height; normal; normal | <number+> | ${LPP}
*list-style-image; none; none | <image>
*list-style-position; outside; inside | outside
*list-style-type; disc; <string> | none | <counter-style>
margin-block-end; 0px; auto | ${LP}
margin-block-start; 0px; auto | ${LP}
margin-bottom; 0px; auto | ${LP}
margin-inline-end; 0px; auto | ${LP}
margin-inline-start; 0px; auto | ${LP}
margin-left; 0px; auto | ${LP}
margin-right; 0px; auto | ${LP}
margin-top; 0px; auto | ${LP}
*marker-end; none; none | <url>
*marker-mid; none; none | <url>
*marker-start; none; none | <url>
mask-clip; border-box; [ <mask-box> | no-clip | text | border | padding | content ]#
mask-composite; add; [ add | subtract | intersect | exclude ]#
mask-image; none; [ none | <image> ]#
mask-mode; match-source; [ alpha | luminance | match-source ]#
mask-origin; border-box; [ <mask-box> | border | padding | content ]#
mask-position-x; 0%; <x-side>#
mask-position-y; 0%; <y-side>#
mask-repeat; repeat; <repeat-style>#
mask-size; auto; <bg-size>#
mask-type; luminance; luminance | alpha
*math-depth; 0; auto-add | <integer>
*math-shift; normal; normal | compact
*math-style; normal; normal | compact
max-block-size; none; <max-size>
max-height; none; <max-size>
max-inline-size; none; <max-size>
max-width; none; <max-size>
min-block-size; auto; <auto-size>
min-height; auto; <auto-size>
min-inline-size; auto; <auto-size>
min-width; auto; <auto-size>
mix-blend-mode; normal; normal | multiply | screen | overlay | darken | lighten | color-dodge | color-burn | hard-light | soft-light | difference | exclusion | hue | saturation | color | luminosity | plus-lighter
object-fit; fill; fill | contain | cover | none | scale-down
object-position; 50% 50%; <position>
object-view-box; none; none | <shape>
offset-anchor; auto; auto | <position>
offset-distance; 0px; ${LP}
offset-path; none; none | [ <ray-call> | <url> | <shape> ] || <mask-box>
offset-position; normal; normal | auto | <position>
offset-rotate; auto; [ auto | reverse ] || <angle>
opacity; 1; <number-percentage>
order; 0; <integer>
*orphans; 2; <integer+>
outline-color; auto; auto | <color>
outline-offset; 0px; <length>
outline-style; none; auto | none | dotted | dashed | solid | double | groove | ridge | inset | outset
outline-width; medium; <line-width>
overflow-anchor; auto; auto | none
overflow-block; visible; visible | hidden | clip | scroll | auto
overflow-clip-margin; 0px; <visual> || <length+>
overflow-inline; visible; visible | hidden | clip | scroll | auto
*overflow-wrap; normal; normal | break-word | anywhere
overflow-x; visible; visible | hidden | clip | scroll | auto | overlay
overflow-y; visible; visible | hidden | clip | scroll | auto | overlay
overlay; none; none | auto
overscroll-behavior-block; auto; auto | contain | none
overscroll-behavior-inline; auto; auto | contain | none
overscroll-behavior-x; auto; auto | contain | none
overscroll-behavior-y; auto; auto | contain | none
padding-block-end; 0px; ${LPP}
padding-block-start; 0px; ${LPP}
padding-bottom; 0px; ${LPP}
padding-inline-end; 0px; ${LPP}
padding-inline-start; 0px; ${LPP}
padding-left; 0px; ${LPP}
padding-right; 0px; ${LPP}
padding-top; 0px; ${LPP}
page; auto; auto | <custom-ident>
*paint-order; normal; normal | fill || stroke || markers
perspective; none; none | <length+>
perspective-origin; 50% 50%; <position>
*pointer-events; auto; auto | none | visiblepainted | visiblefill | visiblestroke | visible | painted | fill | stroke | bounding-box | all
position; static; static | relative | absolute | fixed | sticky | -webkit-sticky
position-anchor; auto; auto | <dashed-ident>
position-area; none; none | <custom-ident>{1,2}
position-try-fallbacks; none; none | [ <dashed-ident> || [ flip-block || flip-inline || flip-start ] ]#
position-try-order; normal; normal | most-width | most-height | most-block-size | most-inline-size
position-visibility; anchors-visible; always | anchors-visible | no-overflow
*print-color-adjust; economy; economy | exact
*quotes; auto; auto | none | [ <string> <string> ]+
r; 0px; ${LPP}
*reading-flow; normal; normal | flex-visual | flex-flow | grid-rows | grid-columns | grid-order | source-order
reading-order; 0; <integer>
resize; none; none | both | horizontal | vertical | block | inline
right; auto; auto | ${LP} | <anchor-call>
rotate; none; none | <angle> | [ x | y | z | <number>{3} ] && <angle>
row-gap; normal; normal | ${LPP}
*ruby-align; space-around; space-around | start | center | space-between
*ruby-position; over; over | under | alternate
rx; auto; auto | ${LPP}
ry; auto; auto | ${LPP}
scale; none; none | <number-percentage>{1,3}
scroll-behavior; auto; auto | smooth
scroll-initial-target; none; none | nearest
scroll-margin-block-end; 0px; <length>
scroll-margin-block-start; 0px; <length>
scroll-margin-bottom; 0px; <length>
scroll-margin-inline-end; 0px; <length>
scroll-margin-inline-start; 0px; <length>
scroll-margin-left; 0px; <length>
scroll-margin-right; 0px; <length>
scroll-margin-top; 0px; <length>
scroll-marker-group; none; none | before | after
scroll-padding-block-end; auto; auto | ${LPP}
scroll-padding-block-start; auto; auto | ${LPP}
scroll-padding-bottom; auto; auto | ${LPP}
scroll-padding-inline-end; auto; auto | ${LPP}
scroll-padding-inline-start; auto; auto | ${LPP}
scroll-padding-left; auto; auto | ${LPP}
scroll-padding-right; auto; auto | ${LPP}
scroll-padding-top; auto; auto | ${LPP}
scroll-snap-align; none; [ none | start | end | center ]{1,2}
scroll-snap-stop; normal; normal | always
scroll-snap-type; none; none | [ x | y | block | inline | both ] [ mandatory | proximity ]?
scroll-timeline-axis; block; [ block | inline | x | y ]#
scroll-timeline-name; none; [ none | <dashed-ident> ]#
*scrollbar-color; auto; auto | <color>{2}
scrollbar-gutter; auto; auto | stable && both-edges?
scrollbar-width; auto; auto | thin | none
shape-image-threshold; 0; <number-percentage>
shape-margin; 0px; ${LPP}
shape-outside; none; none | [ <shape> || <mask-box> ] | <image>
*shape-rendering; auto; auto | optimizespeed | crispedges | geometricprecision
*speak; normal; none | normal | spell-out | digits | literal-punctuation | no-punctuation
stop-color; rgb(0, 0, 0); <color>
stop-opacity; 1; <number-percentage>
*stroke; none; none | <color> | context-fill | context-stroke | <url> [ none | <color> ]?
*stroke-dasharray; none; none | [ [ ${LPP} | <number+> ]+ ]#
*stroke-dashoffset; 0px; ${LP} | <number>
*stroke-linecap; butt; butt | round | square
*stroke-linejoin; miter; miter | round | bevel
*stroke-miterlimit; 4; <number+>
*stroke-opacity; 1; <number-percentage>
*stroke-width; 1px; ${LPP} | <number+>
*tab-size; 8; <number+> | <length+>
table-layout; auto; auto | fixed
*text-align; start; start | end | left | right | center | justify | match-parent | -webkit-left | -webkit-right | -webkit-center | -webkit-match-parent | -internal-center
*text-align-last; auto; auto | start | end | left | right | center | justify | match-parent
*text-anchor; start; start | middle | end
*text-autospace; no-autospace; normal | no-autospace
text-box-edge; auto; auto | [ text | cap | ex ] [ text | alphabetic ]?
text-box-trim; none; none | trim-start | trim-end | trim-both
*text-combine-upright; none; none | all
text-decoration-color; currentcolor; <color>
text-decoration-line; none; none | underline || overline || line-through || blink | spelling-error | grammar-error
*text-decoration-skip-ink; auto; auto | none | all
text-decoration-style; solid; solid | double | dotted | dashed | wavy
text-decoration-thickness; auto; auto | from-font | ${LP}
*text-emphasis-color; currentcolor; <color>
*text-emphasis-position; over; [ over | under ] && [ right | left ]? | auto
*text-emphasis-style; none; none | [ filled | open ] || [ dot | circle | double-circle | triangle | sesame ] | <string>
*text-indent; 0px; ${LP} && hanging? && each-line?
*text-orientation; mixed; mixed | upright | sideways | sideways-right
text-overflow; clip; [ clip | ellipsis | <string> ]{1,2}
*text-rendering; auto; auto | optimizespeed | optimizelegibility | geometricprecision
*text-shadow; none; none | <text-shadow-one>#
*text-size-adjust; auto; auto | none | <percentage+>
*text-spacing-trim; normal; normal | space-all | space-first | trim-start
*text-transform; none; none | [ capitalize | uppercase | lowercase ] || full-width || full-size-kana | math-auto
*text-underline-offset; auto; auto | ${LP}
*text-underline-position; auto; auto | [ under | from-font ] || [ left | right ]
*text-wrap-mode; wrap; wrap | nowrap
*text-wrap-style; auto; auto | balance | stable | pretty
timeline-scope; none; none | all | <dashed-ident>#
top; auto; auto | ${LP} | <anchor-call>
touch-action; auto; auto | none | manipulation | [ [ pan-x | pan-left | pan-right ] || [ pan-y | pan-up | pan-down ] || pinch-zoom ]
transform; none; none | <transform>+
transform-box; view-box; content-box | border-box | fill-box | stroke-box | view-box
transform-origin; 50% 50%; [ left | center | right | ${LP} ] [ top | center | bottom | ${LP} ] <length>? | [ top | center | bottom ] [ left | center | right ] <length>? | left | center | right | top | bottom | ${LP}
transform-style; flat; flat | preserve-3d
transition-behavior; normal; [ normal | allow-discrete ]#
transition-delay; 0s; <time>#
transition-duration; 0s; <time+>#
transition-property; all; none | <custom-ident>#
transition-timing-function; ease; <easing>#
translate; none; none | ${LP} [ ${LP} <length>? ]?
unicode-bidi; normal; normal | embed | isolate | bidi-override | isolate-override | plaintext | -webkit-isolate
user-select; auto; auto | text | none | contain | all
vector-effect; none; none | non-scaling-stroke
vertical-align; baseline; baseline | sub | super | top | text-top | middle | bottom | text-bottom | -webkit-baseline-middle | ${LP}
view-timeline-axis; block; [ block | inline | x | y ]#
view-timeline-inset; auto; [ [ auto | ${LP} ]{1,2} ]#
view-timeline-name; none; [ none | <dashed-ident> ]#
view-transition-class; none; none | <custom-ident>+
view-transition-group; normal; normal | contain | nearest | <custom-ident>
view-transition-name; none; none | <custom-ident>
*visibility; visible; visible | hidden | collapse
*white-space-collapse; collapse; collapse | preserve | preserve-breaks | preserve-spaces | break-spaces
*widows; 2; <integer+>
width; auto; <auto-size>
will-change; auto; auto | <custom-ident>#
*word-break; normal; normal | break-all | keep-all | auto-phrase | break-word
*word-spacing; normal; ${SPACING}
*writing-mode; horizontal-tb; horizontal-tb | vertical-rl | vertical-lr | sideways-rl | sideways-lr | lr | lr-tb | rl | rl-tb | tb | tb-rl
x; 0px; ${LP}
y; 0px; ${LP}
z-index; auto; auto | <integer>
zoom; 1; normal | reset | <number-percentage+>
*-webkit-border-horizontal-spacing; 0px; <length+>
-webkit-border-image; none; none | <image> <number-percentage+>{0,4} [ stretch | repeat | round | space ]{0,2}
*-webkit-border-vertical-spacing; 0px; <length+>
-webkit-box-align; stretch; stretch | start | end | center | baseline
*-webkit-box-direction; normal; normal | reverse
-webkit-box-flex; 0; <number>
-webkit-box-ordinal-group; 1; <integer+>
-webkit-box-orient; horizontal; horizontal | vertical | inline-axis | block-axis
-webkit-box-pack; start; start | end | center | justify
-webkit-box-reflect; none; none | [ above | below | left | right ] ${LP}? <image>?
*-webkit-font-smoothing; auto; auto | none | antialiased | subpixel-antialiased
*-webkit-line-break; auto; auto | loose | normal | strict | anywhere | after-white-space
-webkit-line-clamp; none; none | <integer+>
*-webkit-locale; auto; auto | <string>
-webkit-mask-box-image-outset; 0; [ <number+> | <length+> ]{1,4}
-webkit-mask-box-image-repeat; stretch; [ stretch | repeat | round | space ]{1,2}
-webkit-mask-box-image-slice; 0 fill; <number-percentage+>{1,4} && fill?
-webkit-mask-box-image-source; none; none | <image>
-webkit-mask-box-image-width; auto; [ ${LPP} | <number+> | auto ]{1,4}
*-webkit-rtl-ordering; logical; logical | visual
*-webkit-tap-highlight-color; rgba(0, 0, 0, 0.18); <color>
*-webkit-text-fill-color; currentcolor; <color>
*-webkit-text-security; none; none | disc | circle | square
*-webkit-text-stroke-color; currentcolor; <color>
*-webkit-text-stroke-width; 0px; <line-width>
-webkit-user-drag; auto; auto | none | element
*-webkit-user-modify; read-only; read-only | read-write | read-write-plaintext-only
`;

const table = new Map<string, Property>();
function load(): Map<string, Property> {
  if (table.size) return table;
  for (const line of TABLE.trim().split('\n')) {
    const [head, initial, ...syntax] = line.split('; ');
    const inherited = head[0] === '*';
    const name = inherited ? head.slice(1) : head;
    const text = syntax.join('; ');
    table.set(name, { name, initial, syntax: text, inherited, colors: /color>|image>|shadow|filter-one/.test(text) });
  }
  return table;
}
export const propertyOf = (name: string): Property | undefined => load().get(name);

// Computed styles list them in this order
let names: string[] | undefined;
const HIDDEN = new Set(['-webkit-border-horizontal-spacing', '-webkit-border-vertical-spacing', '-webkit-font-smoothing', 'app-region', 'font-language-override']);
export const longhandNames = (): string[] => (names ??= [...load().keys()].filter(n => !HIDDEN.has(n) || n === '-webkit-font-smoothing').sort((a, b) => (a[0] === '-' ? 1 : 0) - (b[0] === '-' ? 1 : 0) || (a < b ? -1 : 1)));

// ---- Other names of properties
const PREFIXED = 'align-content align-items align-self animation animation-delay animation-direction animation-duration animation-fill-mode animation-iteration-count animation-name animation-play-state animation-timing-function appearance '
  + 'backface-visibility background-clip background-origin background-size border-bottom-left-radius border-bottom-right-radius border-radius border-top-left-radius border-top-right-radius box-shadow box-sizing clip-path '
  + 'box-decoration-break column-count column-gap column-rule column-rule-color column-rule-style column-rule-width column-span column-width columns filter flex flex-basis flex-direction flex-flow flex-grow flex-shrink flex-wrap font-feature-settings '
  + 'hyphenate-character justify-content mask mask-clip mask-composite mask-image mask-origin mask-position mask-position-x mask-position-y mask-repeat mask-size opacity order perspective perspective-origin print-color-adjust ruby-position shape-image-threshold '
  + 'shape-margin shape-outside text-combine text-emphasis text-emphasis-color text-emphasis-position text-emphasis-style text-orientation text-size-adjust transform transform-origin transform-style transition transition-delay '
  + 'transition-duration transition-property transition-timing-function user-select writing-mode app-region';
const ALIASES = new Map<string, string>([
  ...PREFIXED.split(' ').map((n): [string, string] => [`-webkit-${n}`, n]),
  ['word-wrap', 'overflow-wrap'], ['grid-gap', 'gap'], ['grid-row-gap', 'row-gap'], ['grid-column-gap', 'column-gap'], ['-webkit-logical-width', 'inline-size'], ['-webkit-logical-height', 'block-size'],
  ['-webkit-min-logical-width', 'min-inline-size'], ['-webkit-max-logical-width', 'max-inline-size'], ['-webkit-min-logical-height', 'min-block-size'], ['-webkit-max-logical-height', 'max-block-size'],
  ...['margin', 'padding'].flatMap(b => ([['start', 'inline-start'], ['end', 'inline-end'], ['before', 'block-start'], ['after', 'block-end']] as const).map(([o, n]): [string, string] => [`-webkit-${b}-${o}`, `${b}-${n}`])),
  ...([['start', 'inline-start'], ['end', 'inline-end'], ['before', 'block-start'], ['after', 'block-end']] as const).flatMap(([o, n]) => ['', '-color', '-style', '-width'].map((s): [string, string] => [`-webkit-border-${o}${s}`, `border-${n}${s}`])),
  ['-epub-text-transform', 'text-transform'], ['-epub-word-break', 'word-break'], ['-epub-writing-mode', 'writing-mode'], ['-epub-caption-side', 'caption-side'], ['-webkit-text-combine', 'text-combine-upright'],
  ['font-width', 'font-stretch'], ['-webkit-column-break-after', 'break-after'], ['-webkit-column-break-before', 'break-before'], ['-webkit-column-break-inside', 'break-inside'],
]);
// The name a property is kept under; undefined: browsers do not know it
export function canonicalName(name: string): string | undefined {
  if (name.startsWith('--')) return name;
  if (load().has(name) || SHORTHANDS.has(name)) return name;
  const own = ALIASES.get(name);
  return own;
}
export const styleNames = (): string[] => [...load().keys(), ...SHORTHANDS.keys(), ...ALIASES.keys()];

// ---- Shorthands
export type Values = Record<string, string>;
export interface Shorthand {
  name: string;
  longhands: string[];
  // Tokens without spaces to the values of the longhands; those left out get their initial value
  parse(tokens: Token[]): Values | null;
  // `full`: of computed styles, where nothing is left out. '' when the shorthand cannot say it
  write(values: string[], full: boolean): string;
}
export const SHORTHANDS = new Map<string, Shorthand>();
const initialOf = (name: string) => load().get(name)!.initial;
const syntaxOf = (name: string) => load().get(name)!.syntax;
const add = (name: string, longhands: string[], parse: Shorthand['parse'], write: Shorthand['write']) => { SHORTHANDS.set(name, { name, longhands, parse, write }); };

const SIDES = ['top', 'right', 'bottom', 'left'];
const joinFour = ([a, b, c, d]: string[]) => (b === d ? (a === c ? (a === b ? a : `${a} ${b}`) : `${a} ${b} ${c}`) : `${a} ${b} ${c} ${d}`);
function repeated(name: string, longhands: string[]): void {
  add(name, longhands, tokens => {
    const parts: string[] = [];
    const step = (i: number): boolean => (i === tokens.length ? parts.length > 0 : parts.length < longhands.length && matchSome(syntaxOf(longhands[parts.length]), tokens, i, (j, text) => { parts.push(text); if (step(j)) return true; parts.pop(); return false; }));
    if (!step(0)) return null;
    const [a, b = a, c = a, d = b] = parts;
    return Object.fromEntries(longhands.map((n, i) => [n, [a, b, c, d][i]]));
  }, values => (longhands.length === 4 ? joinFour(values) : values[0] === values[1] ? values[0] : values.join(' ')));
}
for (const p of ['margin', 'padding', 'scroll-margin', 'scroll-padding']) {
  repeated(p, SIDES.map(s => `${p}-${s}`));
  for (const axis of ['block', 'inline']) repeated(`${p}-${axis}`, [`${p}-${axis}-start`, `${p}-${axis}-end`]);
}
repeated('inset', SIDES);
for (const axis of ['block', 'inline']) {
  repeated(`inset-${axis}`, [`inset-${axis}-start`, `inset-${axis}-end`]);
  for (const what of ['width', 'style', 'color']) repeated(`border-${axis}-${what}`, [`border-${axis}-start-${what}`, `border-${axis}-end-${what}`]);
}
for (const what of ['width', 'style', 'color']) repeated(`border-${what}`, SIDES.map(s => `border-${s}-${what}`));
repeated('gap', ['row-gap', 'column-gap']);
repeated('overflow', ['overflow-x', 'overflow-y']);
repeated('overscroll-behavior', ['overscroll-behavior-x', 'overscroll-behavior-y']);
repeated('contain-intrinsic-size', ['contain-intrinsic-width', 'contain-intrinsic-height']);
repeated('place-content', ['align-content', 'justify-content']);
repeated('place-items', ['align-items', 'justify-items']);
repeated('place-self', ['align-self', 'justify-self']);
repeated('corner-shape', ['corner-top-left-shape', 'corner-top-right-shape', 'corner-bottom-right-shape', 'corner-bottom-left-shape']);

// Values of `longhands` in any order, from `i` on
function anyOrder(longhands: string[], tokens: Token[], from = 0, to = tokens.length): Values | null {
  const found: Values = {};
  const step = (i: number): boolean => {
    if (i === to) return i > from;
    for (const name of longhands) {
      if (name in found) continue;
      if (matchSome(syntaxOf(name), tokens, i, (j, text) => { if (j > to || j === i) return false; found[name] = text; if (step(j)) return true; delete found[name]; return false; })) return true;
    }
    return false;
  };
  return step(from) ? found : null;
}
// `main`: written when everything has its initial value
function mixed(name: string, longhands: string[], main: string, order = longhands): void {
  add(name, longhands, tokens => anyOrder(longhands, tokens), (values, full) => {
    const at = (n: string) => values[longhands.indexOf(n)];
    const words = order.filter(n => full || at(n) !== initialOf(n)).map(at);
    return words.join(' ') || at(main);
  });
}
const line = (side: string) => ['width', 'style', 'color'].map(w => `${side}-${w}`);
for (const s of [...SIDES, 'block-start', 'block-end', 'inline-start', 'inline-end']) mixed(`border-${s}`, line(`border-${s}`), `border-${s}-style`);
mixed('outline', line('outline'), 'outline-style', ['outline-color', 'outline-style', 'outline-width']);
mixed('column-rule', line('column-rule'), 'column-rule-style');
mixed('flex-flow', ['flex-direction', 'flex-wrap'], 'flex-direction');
mixed('text-emphasis', ['text-emphasis-style', 'text-emphasis-color'], 'text-emphasis-style');
mixed('-webkit-text-stroke', ['-webkit-text-stroke-width', '-webkit-text-stroke-color'], '-webkit-text-stroke-width');
mixed('columns', ['column-width', 'column-count'], 'column-width');
mixed('text-decoration', ['text-decoration-line', 'text-decoration-thickness', 'text-decoration-style', 'text-decoration-color'], 'text-decoration-line');
mixed('text-box', ['text-box-trim', 'text-box-edge'], 'text-box-trim');
mixed('text-wrap', ['text-wrap-mode', 'text-wrap-style'], 'text-wrap-mode');
mixed('position-try', ['position-try-order', 'position-try-fallbacks'], 'position-try-fallbacks');
{
  const { parse } = SHORTHANDS.get('text-decoration')!;
  const names = SHORTHANDS.get('text-decoration')!.longhands;
  // The thickness is written only when it is not auto, also in computed styles
  add('text-decoration', names, parse, (v, full) => names.map((n, i) => (v[i] !== initialOf(n) || (full && i !== 1) ? v[i] : '')).filter(Boolean).join(' ') || v[0]);
}
{
  const names = ['list-style-position', 'list-style-image', 'list-style-type'];
  add('list-style', names, tokens => {
    const nones = tokens.filter(t => t.t === 'ident' && t.v.toLowerCase() === 'none').length;
    const rest = tokens.filter(t => !(t.t === 'ident' && t.v.toLowerCase() === 'none'));
    if (!nones) return anyOrder(names, tokens);
    if (nones > 2) return null;
    const found = rest.length ? anyOrder(names, rest) : {};
    if (!found || nones > 2 - Object.keys(found).filter(n => n !== names[0]).length) return null;
    found['list-style-type'] ??= 'none';
    return found;
  }, (v, full) => (full ? v.join(' ') : names.map((n, i) => (v[i] !== initialOf(n) ? v[i] : '')).filter(Boolean).join(' ') || v[0]));
}

// ---- Borders
{
  const all = ['width', 'style', 'color'].flatMap(w => SIDES.map(s => `border-${s}-${w}`));
  const image = ['border-image-source', 'border-image-slice', 'border-image-width', 'border-image-outset', 'border-image-repeat'];
  add('border', [...all, ...image], tokens => {
    const v = anyOrder(line('border-top'), tokens);
    return v && Object.fromEntries(['width', 'style', 'color'].flatMap(w => (v[`border-top-${w}`] === undefined ? [] : SIDES.map(s => [`border-${s}-${w}`, v[`border-top-${w}`]]))));
  }, (v, full) => {
    if ([0, 4, 8].some(k => v.slice(k, k + 4).some(x => x !== v[k])) || image.some((n, i) => v[12 + i] !== initialOf(n) && v[12 + i] !== undefined)) return '';
    return SHORTHANDS.get('border-top')!.write([v[0], v[4], v[8]], full);
  });
  for (const axis of ['block', 'inline']) {
    const names = ['width', 'style', 'color'].flatMap(w => [`border-${axis}-start-${w}`, `border-${axis}-end-${w}`]);
    add(`border-${axis}`, names, tokens => {
      const v = anyOrder(line('border-top'), tokens);
      return v && Object.fromEntries(['width', 'style', 'color'].flatMap(w => (v[`border-top-${w}`] === undefined ? [] : ['start', 'end'].map(s => [`border-${axis}-${s}-${w}`, v[`border-top-${w}`]]))));
    }, (v, full) => (v[0] === v[1] && v[2] === v[3] && v[4] === v[5] ? SHORTHANDS.get('border-top')!.write([v[0], v[2], v[4]], full) : ''));
  }
  const slash = (tokens: Token[]) => { const parts = splitTokens(tokens, '/'); return parts.some(p => !p.length) ? null : parts; };
  const parseImage = (names: string[]) => (tokens: Token[]): Values | null => {
    // source || slice [ / width? [ / outset ]? ]? || repeat
    const first = tokens.findIndex(t => t.t === 'delim' && t.v === '/');
    if (first < 0) return anyOrder([names[0], names[1], names[4]], tokens);
    const parts = splitTokens(tokens, '/');
    if (parts.length > 3) return null;
    const last = parts[parts.length - 1];
    // What follows the last amount belongs to the source or the repetition
    const amounts = (list: Token[]) => { let n = 0; while (n < list.length && n < 4 && (list[n].t === 'num' || list[n].t === 'pct' || list[n].t === 'dim' || (list[n].t === 'ident' && list[n].v.toLowerCase() === 'auto'))) n++; return n; };
    const n = amounts(last);
    if (!n || (parts.length === 3 && amounts(parts[1]) !== parts[1].length)) return null;
    const out: Values = {};
    const middle = parts.length === 3 ? parts[1] : last.slice(0, n);
    if (middle.length) { const w = matchAll(syntaxOf(names[2]), middle); if (w === null) return null; out[names[2]] = w; }
    if (parts.length === 3) { const o = matchAll(syntaxOf(names[3]), last.slice(0, n)); if (o === null) return null; out[names[3]] = o; }
    const rest = [...parts[0], ...last.slice(n)];
    const more = anyOrder([names[0], names[1], names[4]], rest);
    return more && names[1] in more ? { ...out, ...more } : null;
  };
  const writeImage = (names: string[]) => (v: string[], full: boolean): string => {
    const [source, slice, width, outset, repeat] = v;
    const use = names.map((n, i) => full || v[i] !== initialOf(n));
    const words = [use[0] ? source : ''];
    if (use[1] || use[2] || use[3]) words.push(slice + (use[2] || use[3] ? ` / ${use[2] ? width : ''}${use[3] ? `${use[2] ? ' ' : ''}/ ${outset}` : ''}` : ''));
    if (use[4]) words.push(repeat);
    return words.filter(Boolean).join(' ') || source;
  };
  add('border-image', image, parseImage(image), writeImage(image));
  const box = image.map(n => n.replace('border-image', '-webkit-mask-box-image'));
  add('-webkit-mask-box-image', box, parseImage(box), writeImage(box));

  const corners = ['top-left', 'top-right', 'bottom-right', 'bottom-left'].map(c => `border-${c}-radius`);
  add('border-radius', corners, tokens => {
    const parts = slash(tokens);
    if (!parts || parts.length > 2) return null;
    const sides = parts.map(p => (p.length <= 4 ? p.map(t => matchAll(LPP, [t])) : [null]));
    if (sides.some(s => s.includes(null))) return null;
    const [h, v = h] = sides.map(s => { const [a, b = a, c = a, d = b] = s as string[]; return [a, b, c, d]; });
    return Object.fromEntries(corners.map((n, i) => [n, h[i] === v[i] ? h[i] : `${h[i]} ${v[i]}`]));
  }, values => {
    const pairs = values.map(v => { const w = topWords(v); return [w[0], w[1] ?? w[0]]; });
    const h = joinFour(pairs.map(p => p[0])), v = joinFour(pairs.map(p => p[1]));
    return h === v ? h : `${h} / ${v}`;
  });
}
// Words and comma separated parts outside brackets and strings
function pieces(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0, from = 0, q = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') i++;
    else if (q) { if (ch === q) q = ''; }
    else if (ch === '"') q = ch;
    else if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (ch === sep && !depth) { out.push(text.slice(from, i).trim()); from = i + 1; }
  }
  out.push(text.slice(from).trim());
  return out.filter(Boolean);
}
export const topWords = (text: string): string[] => pieces(text, ' ');
export const topParts = (text: string): string[] => pieces(text, ',');

// ---- Shorthands with layers: background, mask, animation, transition
function layered(name: string, longhands: string[], parseLayer: (tokens: Token[], last: boolean) => Values | null, writeLayer: (v: Values, full: boolean, last: boolean) => string, single: string[] = []): void {
  add(name, longhands, tokens => {
    const layers = splitTokens(tokens);
    const found: Values[] = [];
    for (let i = 0; i < layers.length; i++) { const v = layers[i].length ? parseLayer(layers[i], i === layers.length - 1) : null; if (!v) return null; found.push(v); }
    return Object.fromEntries(longhands.map(n => [n, single.includes(n) ? found[found.length - 1][n] ?? initialOf(n) : found.map(v => v[n] ?? initialOf(n)).join(', ')]));
  }, (values, full) => {
    const lists = values.map((v, i) => (single.includes(longhands[i]) ? [v] : topParts(v)));
    const count = Math.max(...lists.map((l, i) => (single.includes(longhands[i]) ? 1 : l.length)));
    if (!full && lists.some((l, i) => !single.includes(longhands[i]) && l.length !== count)) return '';
    const out: string[] = [];
    for (let k = 0; k < count; k++) {
      const v = Object.fromEntries(longhands.map((n, i) => [n, single.includes(n) ? lists[i][0] : lists[i][k % lists[i].length]]));
      out.push(writeLayer(v, full, k === count - 1));
    }
    return out.join(', ');
  });
}
{
  const splitPosition = (text: string): [string, string] => { const w = topWords(text); return w.length === 4 ? [`${w[0]} ${w[1]}`, `${w[2]} ${w[3]}`] : w.length === 3 ? (/^\D/.test(w[1]) ? [w[0], `${w[1]} ${w[2]}`] : [`${w[0]} ${w[1]}`, w[2]]) : [w[0], w[1]]; };
  const positionShorthand = (name: string) => add(name, [`${name}-x`, `${name}-y`], tokens => {
    const layers = splitTokens(tokens).map(p => matchAll('<position>', p));
    if (layers.includes(null)) return null;
    const both = layers.map(l => splitPosition(l!));
    return { [`${name}-x`]: both.map(b => b[0]).join(', '), [`${name}-y`]: both.map(b => b[1]).join(', ') };
  }, ([x, y]) => { const a = topParts(x), b = topParts(y); return a.length === b.length ? a.map((v, i) => `${v} ${b[i]}`).join(', ') : ''; });
  positionShorthand('background-position');
  positionShorthand('mask-position');

  // Images, position / size, repeat and boxes of one layer
  const layer = (p: string, rest: string[], boxes: [string, string]) => (tokens: Token[], last: boolean): Values | null => {
    const out: Values = {};
    const slash = tokens.findIndex(t => t.t === 'delim' && t.v === '/');
    let list = tokens;
    let sizeAt = -1;
    if (slash >= 0) {
      // As many tokens as fit are the size
      let n = 0;
      for (let k = Math.min(2, tokens.length - slash - 1); k > 0 && !n; k--) { const size = matchAll('<bg-size>', tokens.slice(slash + 1, slash + 1 + k)); if (size) { out[`${p}-size`] = size; n = k; } }
      if (!n) return null;
      list = [...tokens.slice(0, slash), ...tokens.slice(slash + 1 + n)];
      sizeAt = slash;
    }
    const names = [`${p}-image`, `${p}-repeat`, ...rest, ...(last && p === 'background' ? ['background-color'] : [])];
    let position = '';
    const found: string[] = [];
    const step = (i: number): boolean => {
      if (i === list.length) return i > 0 && (sizeAt < 0 || position !== '');
      for (const name of names) {
        if (name in out) continue;
        if (matchSome(one(name), list, i, (j, text) => { if (j === i) return false; out[name] = text; if (step(j)) return true; delete out[name]; return false; })) return true;
      }
      if (found.length < 2 && matchSome('<box-any>'.replace('<box-any>', p === 'mask' ? '<mask-box> | no-clip' : '<visual> | text'), list, i, (j, text) => { found.push(text); if (step(j)) return true; found.pop(); return false; })) return true;
      if (!position && matchSome('<position>', list, i, (j, text) => { if (sizeAt >= 0 && j !== sizeAt) return false; position = text; if (step(j)) return true; position = ''; return false; })) return true;
      return false;
    };
    if (!step(0)) return null;
    if (position) [out[`${p}-position-x`], out[`${p}-position-y`]] = splitPosition(position);
    if (found.length) {
      const [first, second = first] = found;
      const origin = first === 'no-clip' || first === 'text' ? undefined : first;
      if (origin) out[boxes[0]] = origin;
      out[boxes[1]] = second;
      if (first === 'text' && found.length === 2) { out[boxes[0]] = second; out[boxes[1]] = first; }
    }
    return out;
  };
  const one = (name: string) => { const s = syntaxOf(name); return s.replace(/^\[ (.*) \]#$|^(.*)#$/, (_m, a, b) => a ?? b); };
  const write = (p: string, order: string[], boxes: [string, string]) => (v: Values, full: boolean, last: boolean): string => {
    const use = (n: string) => full || v[n] !== initialOf(n);
    const words: string[] = [];
    if (p === 'background' && last && full) words.push(v['background-color']);
    for (const n of order) {
      if (n === `${p}-position-x`) { if (use(n) || use(`${p}-position-y`) || use(`${p}-size`)) words.push(`${v[n]} ${v[`${p}-position-y`]}${use(`${p}-size`) ? ` / ${v[`${p}-size`]}` : ''}`); continue; }
      if (use(n)) words.push(v[n]);
    }
    const [origin, clip] = boxes.map(b => v[b]);
    if (full || origin !== initialOf(boxes[0]) || clip !== initialOf(boxes[1])) { if (origin === clip && !full) words.push(origin); else words.push(origin, clip); }
    if (p === 'background' && last && !full && use('background-color')) words.push(v['background-color']);
    return words.join(' ') || (p === 'background' && last ? v['background-color'] === 'transparent' ? 'none' : v['background-color'] : 'none');
  };
  layered('background', ['background-image', 'background-position-x', 'background-position-y', 'background-size', 'background-repeat', 'background-attachment', 'background-origin', 'background-clip', 'background-color'],
    layer('background', ['background-attachment'], ['background-origin', 'background-clip']), write('background', ['background-image', 'background-repeat', 'background-attachment', 'background-position-x'], ['background-origin', 'background-clip']), ['background-color']);
  layered('mask', ['mask-image', 'mask-position-x', 'mask-position-y', 'mask-size', 'mask-repeat', 'mask-origin', 'mask-clip', 'mask-composite', 'mask-mode'],
    layer('mask', ['mask-composite', 'mask-mode'], ['mask-origin', 'mask-clip']), (v, full, last) => write('mask', ['mask-image', 'mask-position-x', 'mask-repeat', 'mask-composite', 'mask-mode'], ['mask-origin', 'mask-clip'])(v, false && full, last));

  const simple = (names: string[], order: string[], main: string): [(t: Token[]) => Values | null, (v: Values, full: boolean) => string] => [
    tokens => {
      const out: Values = {};
      const step = (i: number): boolean => {
        if (i === tokens.length) return i > 0;
        for (const n of names) {
          if (n in out) continue;
          if (matchSome(one(n), tokens, i, (j, text) => { if (j === i) return false; out[n] = text; if (step(j)) return true; delete out[n]; return false; })) return true;
        }
        return false;
      };
      return step(0) ? out : null;
    },
    (v, full) => order.filter(n => full || v[n] !== initialOf(n) || (n.endsWith('-duration') && v[n.replace('duration', 'delay')] !== '0s')).map(n => v[n]).join(' ') || v[main],
  ];
  const A = (n: string) => `animation-${n}`;
  const animation = ['duration', 'timing-function', 'delay', 'iteration-count', 'direction', 'fill-mode', 'play-state', 'name'].map(A);
  const [parseAnimation, writeAnimation] = simple(animation, animation, A('name'));
  const others = [A('timeline'), A('range-start'), A('range-end')];
  layered('animation', [...animation, ...others], parseAnimation, (v, full) => (others.some(n => v[n] !== initialOf(n)) ? '' : writeAnimation(v, full)));
  const T = (n: string) => `transition-${n}`;
  const transition = ['property', 'duration', 'timing-function', 'delay', 'behavior'].map(T);
  const [parseTransition, writeTransition] = simple(transition.slice().sort((a, b) => (a === T('property') ? 1 : b === T('property') ? -1 : 0)), transition, T('property'));
  layered('transition', transition, tokens => { const v = parseTransition(tokens); if (v && !v[T('property')] && tokens.length === 1 && tokens[0].v.toLowerCase() === 'none') return { [T('property')]: 'none' }; return v; }, (v, full) => (full && v[T('duration')] === '0s' && v[T('delay')] === '0s' && v[T('timing-function')] === 'ease' && v[T('behavior')] === 'normal' ? v[T('property')] : writeTransition(v, false)));
  layered('animation-range', [A('range-start'), A('range-end')], tokens => {
    const names = [A('range-start'), A('range-end')];
    const out: Values = {};
    return matchSome('<timeline-range>', tokens, 0, (i, a) => { out[names[0]] = a; if (i === tokens.length) { out[names[1]] = /^[a-z]/.test(a) && a !== 'normal' ? a.split(' ')[0] : 'normal'; return true; } return matchSome('<timeline-range>', tokens, i, (j, b) => { out[names[1]] = b; return j === tokens.length; }); }) ? out : null;
  }, v => { const [a, b] = Object.values(v); return b === 'normal' || a === b ? a : `${a} ${b}`; });
  for (const p of ['scroll-timeline', 'view-timeline']) {
    const names = [`${p}-name`, `${p}-axis`, ...(p[0] === 'v' ? ['view-timeline-inset'] : [])];
    const [parse, w] = simple(names, names, names[0]);
    layered(p, names, parse, w);
  }
}

// ---- Fonts
const FONT_SYSTEM = new Set(['caption', 'icon', 'menu', 'message-box', 'small-caption', 'status-bar']);
const STRETCH = 'normal | ultra-condensed | extra-condensed | condensed | semi-condensed | semi-expanded | expanded | extra-expanded | ultra-expanded';
const FONT_RESET = ['font-variant-ligatures', 'font-variant-numeric', 'font-variant-east-asian', 'font-variant-alternates', 'font-variant-position', 'font-variant-emoji', 'font-feature-settings', 'font-kerning', 'font-optical-sizing', 'font-size-adjust', 'font-variation-settings'];
add('font', ['font-style', 'font-variant-caps', 'font-weight', 'font-stretch', 'font-size', 'line-height', 'font-family', ...FONT_RESET], tokens => {
  if (tokens.length === 1 && tokens[0].t === 'ident' && FONT_SYSTEM.has(tokens[0].v.toLowerCase())) return { 'font-size': '13.3333px', 'font-family': 'system-ui' };
  const out: Values = {};
  const lead: Array<[string, string]> = [['font-style', syntaxOf('font-style')], ['font-variant-caps', 'normal | small-caps'], ['font-weight', '<font-weight-value>'], ['font-stretch', STRETCH]];
  const step = (i: number, normals: number): boolean => {
    if (tokens[i]?.t === 'ident' && tokens[i].v.toLowerCase() === 'normal' && normals < 4 && step(i + 1, normals + 1)) return true;
    for (const [name, syntax] of lead) {
      if (name in out) continue;
      if (matchSome(syntax, tokens, i, (j, text) => { if (text === 'normal') return false; out[name] = text; if (step(j, normals)) return true; delete out[name]; return false; })) return true;
    }
    return Object.keys(out).filter(n => lead.some(l => l[0] === n)).length + normals <= 4 && matchSome(syntaxOf('font-size'), tokens, i, (j, size) => {
      const rest = (k: number) => { const family = k < tokens.length ? matchAll(syntaxOf('font-family'), tokens.slice(k)) : null; if (!family) return false; out['font-family'] = family; out['font-size'] = size; return true; };
      if (tokens[j]?.t === 'delim' && tokens[j].v === '/') return matchSome(syntaxOf('line-height'), tokens, j + 1, (k, height) => { out['line-height'] = height; return rest(k); });
      return rest(j);
    });
  };
  return step(0, 0) ? out : null;
}, (v, full) => {
  const [style, caps, weight, stretch, size, height, family, ...rest] = v;
  if (rest.some((x, i) => x !== undefined && x !== initialOf(FONT_RESET[i]))) return '';
  if (!/^(normal|small-caps)$/.test(caps)) return '';
  const width = FONT_STRETCH[stretch] ?? (STRETCH.includes(stretch) ? stretch : null);
  if (!width) return '';
  return [style !== 'normal' ? style : '', caps !== 'normal' ? caps : '', weight !== 'normal' && !(full && weight === '400') ? weight : '', width !== 'normal' ? width : '', height !== 'normal' ? `${size} / ${height}` : size, family].filter(Boolean).join(' ');
});
export const FONT_STRETCH: Record<string, string> = { '50%': 'ultra-condensed', '62.5%': 'extra-condensed', '75%': 'condensed', '87.5%': 'semi-condensed', '100%': 'normal', '112.5%': 'semi-expanded', '125%': 'expanded', '150%': 'extra-expanded', '200%': 'ultra-expanded' };
{
  const names = ['ligatures', 'caps', 'alternates', 'numeric', 'east-asian', 'position', 'emoji'].map(n => `font-variant-${n}`);
  add('font-variant', names, tokens => {
    if (tokens.length === 1 && tokens[0].t === 'ident' && tokens[0].v.toLowerCase() === 'normal') return {};
    if (tokens.length === 1 && tokens[0].t === 'ident' && tokens[0].v.toLowerCase() === 'none') return { 'font-variant-ligatures': 'none' };
    return tokens.some(t => t.t === 'ident' && /^(normal|none)$/i.test(t.v)) ? null : anyOrder(names, tokens);
  }, v => { const words = v.filter(x => x !== 'normal'); return !words.length ? 'normal' : words.includes('none') && words.length > 1 ? '' : words.join(' '); });
  const parts = ['font-synthesis-weight', 'font-synthesis-style', 'font-synthesis-small-caps'], short = ['weight', 'style', 'small-caps'];
  add('font-synthesis', parts, tokens => {
    const text = matchAll('none | weight || style || small-caps', tokens)?.split(' ');
    return text ? Object.fromEntries(parts.map((n, i) => [n, text.includes(short[i]) ? 'auto' : 'none'])) : null;
  }, v => (v.some(x => x !== 'auto' && x !== 'none') ? '' : short.filter((_s, i) => v[i] === 'auto').join(' ') || 'none'));
}

// ---- White space
const SPACES: Record<string, [string, string]> = { normal: ['collapse', 'wrap'], pre: ['preserve', 'nowrap'], 'pre-wrap': ['preserve', 'wrap'], 'pre-line': ['preserve-breaks', 'wrap'], nowrap: ['collapse', 'nowrap'], 'break-spaces': ['break-spaces', 'wrap'] };
add('white-space', ['white-space-collapse', 'text-wrap-mode'], tokens => {
  const word = tokens.length === 1 && tokens[0].t === 'ident' ? SPACES[tokens[0].v.toLowerCase()] : undefined;
  return word ? { 'white-space-collapse': word[0], 'text-wrap-mode': word[1] } : anyOrder(['white-space-collapse', 'text-wrap-mode'], tokens);
}, ([a, b]) => Object.keys(SPACES).find(k => SPACES[k][0] === a && SPACES[k][1] === b) ?? (b === 'wrap' ? a : a === 'collapse' ? b : `${a} ${b}`));

// ---- Flex and grid
add('flex', ['flex-grow', 'flex-shrink', 'flex-basis'], tokens => {
  if (tokens.length === 1 && tokens[0].t === 'ident' && tokens[0].v.toLowerCase() === 'none') return { 'flex-grow': '0', 'flex-shrink': '0', 'flex-basis': 'auto' };
  let out: Values | null = null;
  const numbers = (i: number, basis: string | null): boolean => matchSome('<number+> <number+>?', tokens, i, (j, text) => {
    const [grow, shrink = '1'] = topWords(text);
    const done = (b: string) => { out = { 'flex-grow': grow, 'flex-shrink': shrink, 'flex-basis': b }; return true; };
    if (j === tokens.length) return done(basis ?? '0%');
    return basis === null && matchSome(syntaxOf('flex-basis'), tokens, j, (k, b) => k === tokens.length && done(b));
  });
  if (numbers(0, null)) return out;
  matchSome(syntaxOf('flex-basis'), tokens, 0, (i, b) => { if (i === tokens.length) { out = { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': b }; return true; } return numbers(i, b); });
  return out;
}, v => v.join(' '));
{
  const isName = (v: string) => /^(?!auto$|span )-?[a-zA-Z_][\w-]*$/.test(v);
  const other = (v: string) => (isName(v) ? v : 'auto');
  const lines = (name: string, names: string[]) => add(name, names, tokens => {
    const parts = splitTokens(tokens, '/').map(p => matchAll('<grid-line>', p));
    if (parts.includes(null) || parts.length > names.length) return null;
    const v = parts as string[];
    if (names.length === 2) return { [names[0]]: v[0], [names[1]]: v[1] ?? other(v[0]) };
    const [a, b = other(a), c = other(a), d = other(b)] = v;
    return { [names[0]]: a, [names[1]]: b, [names[2]]: c, [names[3]]: d };
  }, v => {
    if (names.length === 2) return v[1] === other(v[0]) ? v[0] : v.join(' / ');
    const [a, b, c, d] = v;
    return d !== other(b) ? v.join(' / ') : c !== other(a) ? [a, b, c].join(' / ') : b !== other(a) ? `${a} / ${b}` : a;
  });
  lines('grid-row', ['grid-row-start', 'grid-row-end']);
  lines('grid-column', ['grid-column-start', 'grid-column-end']);
  lines('grid-area', ['grid-row-start', 'grid-column-start', 'grid-row-end', 'grid-column-end']);
  const T = ['grid-template-rows', 'grid-template-columns', 'grid-template-areas'];
  const parseTemplate = (tokens: Token[]): Values | null => {
    if (tokens.length === 1 && tokens[0].t === 'ident' && tokens[0].v.toLowerCase() === 'none') return {};
    const parts = splitTokens(tokens, '/');
    if (parts.length > 2) return null;
    const columns = parts[1] && matchAll(syntaxOf(T[1]), parts[1]);
    if (columns === null) return null;
    if (!parts[0].some(t => t.t === 'str')) { const rows = matchAll(syntaxOf(T[0]), parts[0]); return rows && columns ? { [T[0]]: rows, [T[1]]: columns } : null; }
    // Areas with the size of each row
    const areas: string[] = [], rows: string[] = [];
    let names = '';
    for (let i = 0; i < parts[0].length;) {
      const t = parts[0][i];
      if (t.t === 'block') { const n = matchAll('<line-names>', [t]); if (!n) return null; names = names ? `${names.slice(0, -1)} ${n.slice(1)}` : n; i++; continue; }
      if (t.t !== 'str') return null;
      areas.push(writeToken(t));
      i++;
      let size = 'auto';
      const next = parts[0][i];
      if (next && next.t !== 'str' && next.t !== 'block') { const s = matchAll('<track-size>', [next]); if (!s) return null; size = s; i++; }
      if (names) rows.push(names);
      names = '';
      rows.push(size);
    }
    if (names) rows.push(names);
    return { [T[0]]: rows.join(' '), [T[1]]: columns || 'none', [T[2]]: areas.join(' ') };
  };
  const writeTemplate = ([rows, columns, areas]: string[]): string => {
    if (areas === 'none') return rows === 'none' && columns === 'none' ? 'none' : `${rows} / ${columns}`;
    const strings = topWords(areas), sizes = topWords(rows);
    if (sizes.filter(s => s[0] !== '[').length !== strings.length || /repeat\(/.test(rows)) return '';
    const words: string[] = [];
    let k = 0;
    for (const s of sizes) { if (s[0] === '[') words.push(s); else { words.push(strings[k++]); if (s !== 'auto') words.push(s); } }
    return words.join(' ') + (columns === 'none' ? '' : ` / ${columns}`);
  };
  add('grid-template', T, parseTemplate, writeTemplate);
  const G = [...T, 'grid-auto-rows', 'grid-auto-columns', 'grid-auto-flow'];
  add('grid', G, tokens => {
    const parts = splitTokens(tokens, '/');
    const auto = parts.map(p => p.some(t => t.t === 'ident' && t.v.toLowerCase() === 'auto-flow'));
    if (!auto.includes(true)) return parseTemplate(tokens);
    if (parts.length !== 2 || (auto[0] && auto[1])) return null;
    const k = auto[0] ? 0 : 1;
    const words = parts[k].filter(t => !(t.t === 'ident' && /^(auto-flow|dense)$/i.test(t.v)));
    const dense = parts[k].some(t => t.t === 'ident' && t.v.toLowerCase() === 'dense');
    const size = words.length ? matchAll('<track-size>+', words) : 'auto';
    const template = matchAll(syntaxOf(T[k ? 0 : 1]), parts[1 - k]);
    if (!size || !template) return null;
    return { 'grid-auto-flow': `${k ? 'column' : 'row'}${dense ? ' dense' : ''}`.replace('row dense', 'dense'), [k ? 'grid-auto-columns' : 'grid-auto-rows']: size, [T[k ? 0 : 1]]: template };
  }, v => {
    const [rows, columns, areas, autoRows, autoColumns, flow] = v;
    if (autoRows === 'auto' && autoColumns === 'auto' && flow === 'row') return writeTemplate(v);
    if (areas !== 'none') return '';
    const dense = flow.includes('dense') ? ' dense' : '';
    if (flow.startsWith('column')) return columns === 'none' && autoRows === 'auto' ? `${rows} / auto-flow${dense}${autoColumns === 'auto' ? '' : ` ${autoColumns}`}` : '';
    return rows === 'none' && autoColumns === 'auto' ? `auto-flow${dense}${autoRows === 'auto' ? '' : ` ${autoRows}`} / ${columns}` : '';
  });
}

// ---- The rest
add('container', ['container-name', 'container-type'], tokens => {
  const parts = splitTokens(tokens, '/');
  const name = parts.length <= 2 ? matchAll(syntaxOf('container-name'), parts[0]) : null;
  const type = parts[1] ? matchAll(syntaxOf('container-type'), parts[1]) : 'normal';
  return name && type ? { 'container-name': name, 'container-type': type } : null;
}, ([name, type]) => (type === 'normal' ? name : `${name} / ${type}`));
add('offset', ['offset-position', 'offset-path', 'offset-distance', 'offset-rotate', 'offset-anchor'], tokens => {
  const parts = splitTokens(tokens, '/');
  if (parts.length > 2) return null;
  const anchor = parts[1] ? matchAll(syntaxOf('offset-anchor'), parts[1]) : 'auto';
  if (!anchor) return null;
  const first = anyOrder(['offset-path', 'offset-distance', 'offset-rotate'], parts[0]);
  if (first) return { ...first, 'offset-anchor': anchor };
  let out: Values | null = null;
  matchSome(syntaxOf('offset-position'), parts[0], 0, (i, position) => { const more = i === parts[0].length ? {} : anyOrder(['offset-path', 'offset-distance', 'offset-rotate'], parts[0], i); if (!more) return false; out = { ...more, 'offset-position': position, 'offset-anchor': anchor }; return true; });
  return out;
}, (v) => {
  const words = [v[0] === 'normal' ? '' : v[0], v[1] === 'none' ? '' : v[1], v[2] === '0px' ? '' : v[2], v[3] === 'auto' ? '' : v[3]].filter(Boolean).join(' ') || 'none';
  return v[4] === 'auto' ? words : `${words} / ${v[4]}`;
});
add('marker', ['marker-start', 'marker-mid', 'marker-end'], tokens => { const v = matchAll('none | <url>', tokens); return v ? { 'marker-start': v, 'marker-mid': v, 'marker-end': v } : null; }, v => (v[0] === v[1] && v[1] === v[2] ? v[0] : ''));
for (const [name, target, words] of [['page-break-after', 'break-after', 'auto | always | avoid | left | right'], ['page-break-before', 'break-before', 'auto | always | avoid | left | right'], ['page-break-inside', 'break-inside', 'auto | avoid']]) {
  add(name, [target], tokens => { const v = matchAll(words, tokens); return v ? { [target]: v === 'always' ? 'page' : v } : null; }, ([v]) => (v === 'page' ? 'always' : words.split(' | ').includes(v) ? v : ''));
}
add('all', [], () => null, () => '');
{
  // Everything but custom properties and the two that `all` leaves alone
  let list: string[] | undefined;
  Object.defineProperty(SHORTHANDS.get('all')!, 'longhands', { get: () => (list ??= [...load().keys()].filter(n => n !== 'direction' && n !== 'unicode-bidi')) });
}

// ---- Declarations
// What a declaration sets. `raw`: the value holds var() and is worked out with the element; it was given for `from`
export interface Setting { name: string; value: string; raw?: { from: string; text: string } }

const VARIABLE = /(?:^|[^\w-])(?:var|env|attr)\(/i;
export const hasVariables = (tokens: Token[]): boolean => tokens.some(t => (t.t === 'fn' && (t.v === 'var' || t.v === 'env' || t.v === 'attr')) || (!!t.args && hasVariables(t.args)));
// A comma, or nothing, after the name of the variable
const validVariables = (tokens: Token[]): boolean => tokens.every(t => {
  if (t.t === 'fn' && t.v === 'var') { const [name] = splitTokens(t.args!); if (name.length !== 1 || name[0].t !== 'ident' || !name[0].v.startsWith('--') || name[0].v.length < 3) return false; }
  if (t.t === 'fn' && t.v === 'attr' && !splitTokens(t.args!)[0].some(a => a.t === 'ident')) return false;
  return !t.args || validVariables(t.args);
});

// Keywords that are read as others
const LEGACY: Record<string, Record<string, string>> = {
  display: { '-webkit-flex': 'flex', '-webkit-inline-flex': 'inline-flex', 'block flow': 'block', 'inline flow': 'inline', flow: 'block', 'block flow-root': 'flow-root', 'inline flow-root': 'inline-block', 'block flex': 'flex', 'inline flex': 'inline-flex', 'block grid': 'grid', 'inline grid': 'inline-grid', 'block table': 'table', 'inline table': 'inline-table', 'flow list-item': 'list-item' },
  'writing-mode': { lr: 'horizontal-tb', 'lr-tb': 'horizontal-tb', rl: 'horizontal-tb', 'rl-tb': 'horizontal-tb', tb: 'vertical-rl', 'tb-rl': 'vertical-rl' },
  cursor: { '-webkit-grab': 'grab', '-webkit-grabbing': 'grabbing', '-webkit-zoom-in': 'zoom-in', '-webkit-zoom-out': 'zoom-out' },
  position: { '-webkit-sticky': 'sticky' }, 'overflow-x': { overlay: 'auto' }, 'overflow-y': { overlay: 'auto' }, 'text-orientation': { 'sideways-right': 'sideways' }, 'unicode-bidi': { '-webkit-isolate': 'isolate' },
  'font-weight': { }, 'font-size': { '-webkit-xxx-large': 'xxx-large' }, 'break-after': { }, 'image-rendering': { '-webkit-crisp-edges': 'crisp-edges' },
};
for (const n of ['width', 'height', 'min-width', 'min-height', 'max-width', 'max-height', 'inline-size', 'block-size', 'min-inline-size', 'min-block-size', 'max-inline-size', 'max-block-size', 'flex-basis']) LEGACY[n] = { '-webkit-fit-content': 'fit-content', '-webkit-max-content': 'max-content', '-webkit-min-content': 'min-content' };
// Camel case of SVG keywords
const CASED: Record<string, string> = { currentcolor: 'currentcolor', srgb: 'sRGB', linearrgb: 'linearRGB', optimizespeed: 'optimizeSpeed', optimizequality: 'optimizeQuality', optimizelegibility: 'optimizeLegibility', geometricprecision: 'geometricPrecision', crispedges: 'crispEdges', visiblepainted: 'visiblePainted', visiblefill: 'visibleFill', visiblestroke: 'visibleStroke' };
const CASED_IN = /^(color-interpolation|color-rendering|text-rendering|shape-rendering|pointer-events|image-rendering)/;

function longhandValue(p: Property, tokens: Token[]): string | null {
  let text = matchAll(p.syntax, tokens);
  if (text === null) return null;
  text = LEGACY[p.name]?.[text] ?? text;
  if (CASED_IN.test(p.name)) text = CASED[text] ?? text;
  if (p.name === 'scale') { const w = text.split(' ').map(x => (x.endsWith('%') ? String(parseFloat(x) / 100) : x)); return w.length === 2 && w[0] === w[1] ? w[0] : w.length === 3 && w[2] === '1' ? (w[0] === w[1] ? w[0] : `${w[0]} ${w[1]}`) : w.join(' '); }
  if (/^(border-(top|bottom|start|end)-(left|right|start|end)-radius|border-spacing|border-image-repeat)$/.test(p.name)) { const w = topWords(text); return w[0] === w[1] ? w[0] : text; }
  if (/^(border-image-(slice|width|outset)|-webkit-mask-box-image-(slice|width|outset))$/.test(p.name)) { const w = topWords(text), fill = w.includes('fill'), n = w.filter(x => x !== 'fill'); const [a, b = a, c = a, d = b] = n; return joinFour([a, b, c, d]) + (fill ? ' fill' : ''); }
  if (p.name === 'aspect-ratio') return text.replace(/(^|auto )([\d.]+)$/, '$1$2 / 1');
  if (p.name === 'transform-origin') { const w = topWords(text); if (w.length === 1) return /^(top|bottom)$/.test(w[0]) ? `center ${w[0]}` : `${w[0]} center`; if (/^(top|bottom)$/.test(w[0]) || (/^(left|right)$/.test(w[1]))) [w[0], w[1]] = [w[1], w[0]]; if (w[2] === '0px') w.pop(); return w.join(' '); }
  if (/-(repeat)$/.test(p.name)) return topParts(text).map(l => { const w = l.split(' '); return w[0] === w[1] ? w[0] : l === 'repeat no-repeat' ? 'repeat-x' : l === 'no-repeat repeat' ? 'repeat-y' : l; }).join(', ');
  if (p.name === 'grid-auto-flow') return text === 'row dense' ? 'dense' : text;
  if (p.name === 'quotes' || p.name === 'counter-style') return text;
  if (/^counter-/.test(p.name)) return text === 'none' ? text : text.replace(/([^\s\d][^\s]*)(?!\s+-?\d)(?=\s|$)/g, (m, w, at) => (/^-?\d+$/.test(w) || /^\s+-?\d/.test(text!.slice(at + m.length)) ? m : `${w} ${p.name === 'counter-increment' ? 1 : 0}`));
  if (p.name === 'font-feature-settings') return text.replace(/ (on|1)(?=,|$)/g, '').replace(/ off(?=,|$)/g, ' 0');
  if (p.name === 'text-emphasis-style') return text.replace(/^filled (?=\w)/, '');
  if (p.name === 'text-emphasis-position') return text.replace(/ right$/, '');
  if (p.name === 'font-style') return text === 'oblique 0deg' ? 'normal' : text === 'oblique 14deg' ? 'oblique' : text;
  if (/^(column-count|widows|orphans|-webkit-line-clamp)$/.test(p.name) && text === '0') return null;
  if (p.name === 'grid-template-areas' && text !== 'none') return gridAreas(tokens);
  if (/^contain-intrinsic/.test(p.name)) return text;
  if (/^(grid-(row|column)-(start|end))$/.test(p.name)) { if (/^(span )?-?0$|^0 /.test(text) || /^span -/.test(text)) return null; return text.replace(/^span 1 (?=\D)/, 'span ').replace(/^span ([^\d-]\S*) (\d+)$/, 'span $2 $1'); }
  return text;
}
// Every name of an area must be a rectangle
function gridAreas(tokens: Token[]): string | null {
  const rows = tokens.map(t => t.v.trim().split(/\s+/).map(w => (/^\.+$/.test(w) ? '.' : w)));
  if (rows.some(r => !r[0] || r.length !== rows[0].length)) return null;
  const boxes = new Map<string, [number, number, number, number, number]>();
  rows.forEach((r, y) => r.forEach((name, x) => { if (name === '.') return; const b = boxes.get(name) ?? [x, y, x, y, 0]; boxes.set(name, [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y), b[4] + 1]); }));
  for (const [a, b, c, d, n] of boxes.values()) if ((c - a + 1) * (d - b + 1) !== n) return null;
  return rows.map(r => `"${r.join(' ')}"`).join(' ');
}

const parsed = new Map<string, Setting[] | null>();
// The longhands a declaration sets, with their values as browsers write them; null: browsers ignore it. `name`: from canonicalName()
export function parseDeclaration(name: string, value: string): Setting[] | null {
  const key = `${name}:${value}`;
  let known = parsed.get(key);
  if (known === undefined) {
    if (parsed.size > 20_000) parsed.clear();
    parsed.set(key, (known = readDeclaration(name, value)));
  }
  return known;
}
function readDeclaration(name: string, value: string): Setting[] | null {
  value = value.trim();
  if (name.startsWith('--')) {
    if (name.length < 3) return null;
    const tokens = parseValues(value);
    if (!tokens || tokens.some(t => t.t === 'delim' && (t.v === ';' || t.v === '!')) || !validVariables(tokens)) return null;
    return [{ name, value: tokens.length === 1 && tokens[0].t === 'ident' && WIDE.has(tokens[0].v.toLowerCase()) ? tokens[0].v.toLowerCase() : value, ...(VARIABLE.test(value) && hasVariables(tokens) ? { raw: { from: name, text: value } } : {}) }];
  }
  const all = parseValues(value);
  if (!all?.length || all.some(t => t.t === 'delim' && (t.v === ';' || t.v === '!'))) return null;
  const shorthand = SHORTHANDS.get(name);
  const names = shorthand ? shorthand.longhands : [name];
  if (VARIABLE.test(value) && hasVariables(all)) return validVariables(all) ? names.map(n => ({ name: n, value: '', raw: { from: name, text: value } })) : null;
  const tokens = all.filter(t => t.t !== 'ws');
  if (tokens.length === 1 && tokens[0].t === 'ident' && WIDE.has(tokens[0].v.toLowerCase())) { const wide = tokens[0].v.toLowerCase(); return names.map(n => ({ name: n, value: wide })); }
  if (!shorthand) { const text = longhandValue(load().get(name)!, tokens); return text === null ? null : [{ name, value: text }]; }
  const values = shorthand.parse(tokens);
  // `font: menu` stands for values of the system: only the shorthand shows it
  const raw = name === 'font' && tokens.length === 1 ? { from: name, text: tokens[0].v.toLowerCase() } : undefined;
  return values && names.map(n => ({ name: n, value: values[n] === undefined ? initialOf(n) : LEGACY[n]?.[values[n]] ?? values[n], ...(raw && { raw }) }));
}

// Shorthands a longhand belongs to, those for most longhands first
const owners = new Map<string, Shorthand[]>();
export function shorthandsOf(longhand: string): Shorthand[] {
  if (!owners.size) {
    const all = [...SHORTHANDS.values()].filter(s => s.name !== 'all' && !s.name.startsWith('page-break') && s.name !== 'animation-range');
    for (const s of all.sort((a, b) => b.longhands.length - a.longhands.length)) for (const n of s.longhands) { const list = owners.get(n); if (list) list.push(s); else owners.set(n, [s]); }
  }
  return owners.get(longhand) ?? [];
}
export { joinWords };
