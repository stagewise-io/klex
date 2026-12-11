declare module '*.md' {
  const content: string;
  export default content;
}

declare module '*.pcm' {
  const content: Uint8Array;
  export default content;
}
