// A readable error reply. Other failures, such as a dropped connection or an
// unreadable body, throw other errors and leave the outcome unknown.
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  })
  const data = await response.json()
  if (!response.ok)
    throw new ApiError(
      response.status,
      data.error ?? "Request failed. Please try again.",
    )
  return data
}
