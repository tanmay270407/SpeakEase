import type { Request, Response } from 'express';
// @ts-ignore
import app from '../dist/server.js';

export default function handler(req: Request, res: Response) {
  const matchedPath = (
    req.headers['x-matched-path'] ||
    req.headers['x-invoke-path'] ||
    req.headers['x-vercel-matched-path']
  ) as string | undefined;

  if (matchedPath && matchedPath !== '/api') {
    const qIndex = req.url.indexOf('?');
    const queryString = qIndex !== -1 ? req.url.slice(qIndex) : '';
    req.url = matchedPath + queryString;
    (req as any).originalUrl = req.url;
  }

  return app(req, res);
}



