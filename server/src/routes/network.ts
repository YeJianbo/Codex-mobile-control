import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {readClashOpenAI,selectClashOpenAI,testClashOpenAI,readClashProvider,selectClashProvider,testClashProvider} from '../services/clashOpenAI.js';

/** Network diagnostics for the proxy-backed model providers. Pure reads and
 * provider selects: no session state, so they migrate out of index.ts as one
 * batch (G7) without changing the API shape. */
export function registerNetworkRoutes(app:FastifyInstance){
  app.get('/api/network/openai',()=>readClashOpenAI());
  app.put('/api/network/openai/node',request=>{
    const body=z.object({group:z.string().min(1).max(300),node:z.string().min(1).max(300)}).parse(request.body);
    return selectClashOpenAI(body.group,body.node);
  });
  app.post('/api/network/openai/test',request=>{
    const body=z.object({group:z.string().min(1).max(300),node:z.string().min(1).max(300)}).parse(request.body);
    return testClashOpenAI(body.group,body.node);
  });
  app.get('/api/network/google',()=>readClashProvider('google'));
  app.put('/api/network/google/node',request=>{
    const body=z.object({group:z.string().min(1).max(300),node:z.string().min(1).max(300)}).parse(request.body);
    return selectClashProvider('google',body.group,body.node);
  });
  app.post('/api/network/google/test',request=>{
    const body=z.object({group:z.string().min(1).max(300),node:z.string().min(1).max(300)}).parse(request.body);
    return testClashProvider('google',body.group,body.node);
  });
}
