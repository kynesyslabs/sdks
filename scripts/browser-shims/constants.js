// Browser stand-in for Node's `constants`: fastfile reads file open flags
// from it only when it opens a file on disk, which a browser never does.
// The values are Linux's, so a stray read still sees numbers.
export const O_RDONLY = 0
export const O_WRONLY = 1
export const O_RDWR = 2
export const O_CREAT = 64
export const O_EXCL = 128
export const O_TRUNC = 512
export default { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_TRUNC }
