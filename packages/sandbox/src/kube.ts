import * as k8s from "@kubernetes/client-node";
import { API_VERSION, type KubeObject, type KubeObjects } from "./agent-sandbox-provider.ts";

/** @kubernetes/client-node の CustomObjectsApi で KubeObjects を実装する。Pod の中では ServiceAccount で認証する。 */
export function kubeObjects(namespace: string, config: k8s.KubeConfig = loadConfig()): KubeObjects {
  const api = config.makeApiClient(k8s.CustomObjectsApi);
  const notFound = (error: unknown): boolean => (error as { code?: number }).code === 404;
  return {
    async create(group, plural, body) {
      try {
        await api.createNamespacedCustomObject({ group, version: API_VERSION, namespace, plural, body });
      } catch (error) {
        // 同じ名前の claim を別の Pod が先に作ったときは、作れたものとして続ける。
        if ((error as { code?: number }).code !== 409) throw error;
      }
    },
    async get(group, plural, name) {
      try {
        return (await api.getNamespacedCustomObject({ group, version: API_VERSION, namespace, plural, name })) as KubeObject;
      } catch (error) {
        if (notFound(error)) return undefined;
        throw error;
      }
    },
    async mergePatch(group, plural, name, patch) {
      await api.patchNamespacedCustomObject(
        { group, version: API_VERSION, namespace, plural, name, body: patch },
        k8s.setHeaderOptions("Content-Type", k8s.PatchStrategy.MergePatch),
      );
    },
    async list(group, plural, labelSelector) {
      const result = (await api.listNamespacedCustomObject({ group, version: API_VERSION, namespace, plural, labelSelector })) as { items?: KubeObject[] };
      return result.items ?? [];
    },
    async delete(group, plural, name) {
      try {
        await api.deleteNamespacedCustomObject({ group, version: API_VERSION, namespace, plural, name });
      } catch (error) {
        if (!notFound(error)) throw error;
      }
    },
  };
}

function loadConfig(): k8s.KubeConfig {
  const config = new k8s.KubeConfig();
  config.loadFromDefault();
  return config;
}
