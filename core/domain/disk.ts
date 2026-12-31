export interface DiskSpace {
  freeBytes(targetPath: string): Promise<number>
  readMountTable(): Promise<string | null>
}
