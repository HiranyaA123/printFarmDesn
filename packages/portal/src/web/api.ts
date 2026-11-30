// Small fetch wrapper. The custom header is the portal's CSRF protection.
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(
  url: string,
  options: { method?: string; body?: unknown } = {}
): Promise<T> {
  const res = await fetch(url, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers: {
      'x-portal-client': 'web',
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: options.body === undefined ? null : JSON.stringify(options.body),
    credentials: 'same-origin',
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : null;
  if (!res.ok)
    throw new ApiError(
      res.status,
      (data as { error?: string } | null)?.error ?? `Request failed (${res.status}).`
    );
  return data as T;
}

/** Multipart upload with progress (fetch has no upload progress). */
export function uploadForm<T>(
  url: string,
  form: FormData,
  onProgress: (fraction: number) => void
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('x-portal-client', 'web');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let data: unknown = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* non-JSON error page */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data as T);
      else
        reject(
          new ApiError(
            xhr.status,
            (data as { error?: string } | null)?.error ?? `Upload failed (${xhr.status}).`
          )
        );
    };
    xhr.onerror = () =>
      reject(new ApiError(0, 'Upload failed. Check your connection and try again.'));
    xhr.send(form);
  });
}

export const fileUrl = (jobId: string, name: string) =>
  `/api/jobs/${encodeURIComponent(jobId)}/files/${name}`;
