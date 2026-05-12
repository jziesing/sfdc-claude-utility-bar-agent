public with sharing class ClaudeAgentController {

    @AuraEnabled
    public static String sendMessage(String payload) {
        String enriched = injectIdentity(payload);
        return doCallout('/api/chat', 'POST', enriched);
    }

    @AuraEnabled(cacheable=false)
    public static String getProvider() {
        return doCallout('/api/provider', 'GET', null);
    }

    @AuraEnabled
    public static String setProvider(String provider) {
        String body = '{"provider":"' + String.escapeSingleQuotes(provider) + '"}';
        return doCallout('/api/provider', 'POST', body);
    }

    /**
     * Add the running user's identity to the request context so the server can
     * resolve their capability bundle. Mutates only the `context` field.
     */
    private static String injectIdentity(String payload) {
        Map<String, Object> body;
        try {
            body = (Map<String, Object>) JSON.deserializeUntyped(payload);
        } catch (Exception e) {
            return payload; // pass through if malformed; server will reject
        }

        Map<String, Object> context = (Map<String, Object>) body.get('context');
        if (context == null) context = new Map<String, Object>();

        context.put('userId', UserInfo.getUserId());
        context.put('userName', UserInfo.getName());
        context.put('profileName', lookupProfileName());
        context.put('roleName', lookupRoleName());
        context.put('permissionSets', lookupPermissionSets());

        body.put('context', context);
        return JSON.serialize(body);
    }

    private static String lookupProfileName() {
        Id profileId = UserInfo.getProfileId();
        if (profileId == null) return null;
        List<Profile> profiles = [SELECT Name FROM Profile WHERE Id = :profileId LIMIT 1];
        return profiles.isEmpty() ? null : profiles[0].Name;
    }

    private static String lookupRoleName() {
        Id roleId = UserInfo.getUserRoleId();
        if (roleId == null) return null;
        List<UserRole> roles = [SELECT Name FROM UserRole WHERE Id = :roleId LIMIT 1];
        return roles.isEmpty() ? null : roles[0].Name;
    }

    private static List<String> lookupPermissionSets() {
        List<String> names = new List<String>();
        for (PermissionSetAssignment psa : [
            SELECT PermissionSet.Name
            FROM PermissionSetAssignment
            WHERE AssigneeId = :UserInfo.getUserId()
              AND PermissionSet.IsOwnedByProfile = false
        ]) {
            names.add(psa.PermissionSet.Name);
        }
        return names;
    }

    private static String doCallout(String path, String method, String body) {
        try {
            HttpRequest req = new HttpRequest();
            req.setEndpoint('callout:Claude_Agent_Server' + path);
            req.setMethod(method);
            req.setHeader('Accept', 'application/json');
            if (body != null) {
                req.setHeader('Content-Type', 'application/json');
                req.setBody(body);
            }
            req.setTimeout(60000);

            HttpResponse res = new Http().send(req);
            Integer status = res.getStatusCode();
            String responseBody = res.getBody();

            if (status >= 200 && status < 300) {
                return responseBody;
            }

            String userMessage = extractErrorMessage(responseBody, status, res.getStatus());
            throw new AuraHandledException(userMessage);
        } catch (CalloutException e) {
            throw new AuraHandledException('Connection error: ' + e.getMessage());
        }
    }

    private static String extractErrorMessage(String body, Integer status, String statusText) {
        if (String.isBlank(body)) {
            return status + ' ' + statusText;
        }
        try {
            Map<String, Object> parsed = (Map<String, Object>) JSON.deserializeUntyped(body);
            Object errMsg = parsed.get('error');
            if (errMsg != null) {
                return String.valueOf(errMsg);
            }
        } catch (Exception ignored) {
            // Body wasn't JSON — fall through
        }
        return status + ' ' + statusText;
    }
}
