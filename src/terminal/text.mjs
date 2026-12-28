// Names and texts of others are not trusted: they must not steer the terminal or turn the line around.
const HIDDEN = /[\0-\x09\x0b-\x1f\x7f-\x9f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g;
export const cleanText = text => String(text).replace(/\r\n?/g, '\n').replace(HIDDEN, ' ');
export const clean = text => cleanText(text).replace(/\n+/g, ' ').trim().slice(0, 300);
