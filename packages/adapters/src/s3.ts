import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { ObjectStore } from "@formica/core";

type Sender = { send: S3Client["send"] };

/**
 * S3 の API でオブジェクトストアを実装する。endpoint を変えれば S3 互換のストレージにも移せる。
 * 上書きしない書き込みは S3 の条件付き書き込み (If-None-Match) で行い、holdout に QA が足すだけの保証にする。
 * 消す操作は契約に無く、holdout の bucket には消す権限も与えない。
 */
export class S3ObjectStore implements ObjectStore {
  readonly #s3: Sender;
  readonly #bucket: string;
  readonly #prefix: string;

  constructor(options: { readonly s3: Sender; readonly bucket: string; readonly prefix?: string }) {
    this.#s3 = options.s3;
    this.#bucket = options.bucket;
    this.#prefix = options.prefix ?? "";
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    try {
      const result = await this.#s3.send(new GetObjectCommand({ Bucket: this.#bucket, Key: this.#prefix + key }));
      return result.Body === undefined ? new Uint8Array() : await result.Body.transformToByteArray();
    } catch (error) {
      if ((error as { name?: string }).name === "NoSuchKey") return undefined;
      // ListBucket を prefix の条件付きでしか持たない役割には、S3 は無いキーにも 404 ではなく 403 を返す。GetObject の判定には
      // prefix が載らないから。そのときは一覧できる範囲でキーを探し、無ければ無いものとして返す。一覧も拒まれれば元の誤りを投げる。
      if ((error as { name?: string }).name === "AccessDenied" && (await this.#absent(key))) return undefined;
      throw error;
    }
  }

  async #absent(key: string): Promise<boolean> {
    try {
      const page = await this.#s3.send(new ListObjectsV2Command({ Bucket: this.#bucket, Prefix: this.#prefix + key, MaxKeys: 1 }));
      return !(page.Contents ?? []).some((item) => item.Key === this.#prefix + key);
    } catch {
      return false;
    }
  }

  async put(key: string, body: Uint8Array | string): Promise<void> {
    await this.#s3.send(new PutObjectCommand({ Bucket: this.#bucket, Key: this.#prefix + key, Body: body }));
  }

  async putIfAbsent(key: string, body: Uint8Array | string): Promise<boolean> {
    try {
      await this.#s3.send(new PutObjectCommand({ Bucket: this.#bucket, Key: this.#prefix + key, Body: body, IfNoneMatch: "*" }));
      return true;
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 412 || (error as { name?: string }).name === "PreconditionFailed") return false;
      throw error;
    }
  }

  async list(prefix: string): Promise<readonly string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.#s3.send(
        new ListObjectsV2Command({ Bucket: this.#bucket, Prefix: this.#prefix + prefix, ...(token === undefined ? {} : { ContinuationToken: token }) }),
      );
      for (const item of page.Contents ?? []) if (item.Key !== undefined) keys.push(item.Key.slice(this.#prefix.length));
      token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
    } while (token !== undefined);
    return keys.sort();
  }

  async remove(key: string): Promise<void> {
    await this.#s3.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: this.#prefix + key }));
  }
}
