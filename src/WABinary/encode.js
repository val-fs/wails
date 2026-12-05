import { encodeNode } from 'whatsapp-rust-bridge';
export { encodeBinaryNode };

const encodeBinaryNode = node => Buffer.from(encodeNode(node));
