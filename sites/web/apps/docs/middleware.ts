import createMiddleware from 'next-intl/middleware';
import { routing } from './i18n/routing';

export default createMiddleware(routing);

export const config = {
  matcher: ['/((?!api(?:/|$)|mcp(?:/|$)|llms\\.txt|sitemap\\.xml|robots\\.txt|_next/static|_next/image|favicon\\.ico|.*\\.md$|.*\\..*).*)'],
};
