package resolve

import (
	"encoding/json"

	"github.com/kb-labs/create/v2/contracts"
)

// componentSelectionConfigPatch projects an explicit request selection into
// the installed config. An omitted selection deliberately leaves older
// service-profile behavior untouched.
func componentSelectionConfigPatch(request contracts.InstallRequest) (*contracts.ConfigPatch, error) {
	if request.Components == nil {
		return nil, nil
	}
	encoded, err := json.Marshal(*request.Components)
	if err != nil {
		return nil, err
	}
	return &contracts.ConfigPatch{
		Path:  "/platform/components",
		JSON:  string(encoded),
		Owner: "request:components",
	}, nil
}
