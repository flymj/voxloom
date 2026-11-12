// Adapted from OpenMausBot src/lib/cn.ts @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
