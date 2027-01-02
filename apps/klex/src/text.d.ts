declare module '*.md' {
  const content: string;
  export default content;
}

declare module '*.opus' {
  const content: Uint8Array;
  export default content;
}
