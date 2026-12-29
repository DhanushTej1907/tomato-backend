// The look of a button, for <button>, <Link> and <a> alike.
const base =
  'inline-flex items-center justify-center gap-2 rounded-full font-bold whitespace-nowrap transition duration-200 cursor-pointer ' +
  'active:translate-y-px disabled:cursor-progress';

// Dark brown on orange, because white on orange is too hard to read.
const looks = {
  main: 'bg-orange text-brown shadow-button hover:bg-orange-bright hover:-translate-y-0.5',
  quiet: 'bg-milk text-brown shadow-soft hover:bg-peach hover:-translate-y-0.5',
};
const sizes = { small: 'px-5 py-2.5 text-base', big: 'px-8 py-4 text-lg' };

export function buttonClass(look: keyof typeof looks = 'main', size: keyof typeof sizes = 'big'): string {
  return `${base} ${looks[look]} ${sizes[size]}`;
}
