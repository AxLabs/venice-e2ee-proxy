import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { sseEvent } from '../utils/openai.util';

interface OpenAIErrorBody {
  error: {
    message: string;
    type: string;
    param: string | null;
    code: string | null;
  };
}

/**
 * Translates any thrown error into the OpenAI error envelope so that
 * OpenAI-compatible clients (Cline, the OpenAI SDK, etc.) can parse failures.
 */
@Catch()
export class OpenAIExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(OpenAIExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const { status, body } = this.toOpenAIError(exception);
    const line = `${request.method} ${request.url} -> ${status}: ${body.error.message}`;

    if (this.shouldLogNotFoundQuietly(exception, status, request)) {
      this.logger.debug(line);
    } else if (status < 500) {
      this.logger.warn(line);
    } else {
      this.logger.error(line, exception instanceof Error ? exception.stack : undefined);
    }

    // Once streaming has started the status can no longer change. Send the error
    // as an SSE event, which OpenAI SDKs raise, and leave out `[DONE]` so the
    // partial answer is not mistaken for a complete one.
    if (response.headersSent) {
      const isSse = String(response.getHeader('content-type')).startsWith('text/event-stream');
      if (isSse && !response.writableEnded) response.write(sseEvent(body));
      response.end();
      return;
    }

    response.status(status).json(body);
  }

  private toOpenAIError(exception: unknown): { status: number; body: OpenAIErrorBody } {
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const responseBody = exception.getResponse();
      const message = this.extractMessage(responseBody, exception.message);
      return {
        status,
        body: {
          error: {
            message,
            type: this.typeForStatus(status),
            param: null,
            code: null,
          },
        },
      };
    }

    const message = exception instanceof Error ? exception.message : 'Internal server error';
    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: {
        error: {
          message,
          type: 'api_error',
          param: null,
          code: null,
        },
      },
    };
  }

  private extractMessage(responseBody: unknown, fallback: string): string {
    if (typeof responseBody === 'string') return responseBody;
    if (responseBody && typeof responseBody === 'object' && 'message' in responseBody) {
      const message = (responseBody as { message: unknown }).message;
      if (Array.isArray(message)) return message.join(', ');
      if (typeof message === 'string') return message;
    }
    return fallback;
  }

  private typeForStatus(status: number): string {
    if (status === HttpStatus.UNAUTHORIZED) return 'authentication_error';
    if (status === HttpStatus.TOO_MANY_REQUESTS) return 'rate_limit_error';
    if (status >= 400 && status < 500) return 'invalid_request_error';
    return 'api_error';
  }

  /** Browser and IDE probes that are not API clients; avoid ERROR + stack traces. */
  private shouldLogNotFoundQuietly(exception: unknown, status: number, request: Request): boolean {
    if (status !== HttpStatus.NOT_FOUND || !(exception instanceof NotFoundException)) {
      return false;
    }
    if (request.method !== 'GET') return false;
    const path = request.path;
    return path === '/' || path === '/json/version' || path === '/favicon.ico';
  }
}
