/** True when two pieces of HTML say the same. Shopify may tidy the HTML it is given. */
export const sameWords = (a: string, b: string): boolean => words(a) === words(b);

const words = (html: string) =>
  html.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&(?:#39|rsquo);/g, "’").replace(/&#8377;/g, "₹")
    .replace(/&amp;/g, "&").replace(/\s+/g, "");
