use wacore_binary::builder::NodeBuilder;
use wacore_binary::{Node, NodeContent};

// Until the engine supplies vc_init, a lightweight start without silence rings the group.
// Existing silence reasons belong to the engine, including both kinds of wave.
pub(super) fn silence_voice_chat_start(node: &mut Node) {
    if node.tag == "call"
        && let Some(NodeContent::Nodes(actions)) = &mut node.content
        && let [offer] = actions.as_mut_slice()
        && offer.tag == "offer"
        && offer.attrs.contains_key("group-jid")
        && offer.attrs().optional_string("lightweight").as_deref() == Some("1")
        && let Some(NodeContent::Nodes(children)) = &mut offer.content
        && !children.iter().any(|child| child.tag == "silence")
        && let Some(net) = children.iter().position(|child| child.tag == "net")
    {
        children.insert(
            net,
            NodeBuilder::new("silence")
                .attr("reason", "vc_init")
                .build(),
        );
    }
}

#[test]
fn keeps_engine_silence_on_voice_chat_starts_and_waves() {
    for reason in ["vc_init", "vc_wave", "vc_wave_all"] {
        let offer = NodeBuilder::new("offer")
            .attr("group-jid", "123@g.us")
            .attr("lightweight", "1")
            .children([
                NodeBuilder::new("audio").build(),
                NodeBuilder::new("silence").attr("reason", reason).build(),
                NodeBuilder::new("net").build(),
                NodeBuilder::new("group_info").build(),
            ])
            .build();
        let mut call = NodeBuilder::new("call").children([offer]).build();
        let original = call.clone();
        silence_voice_chat_start(&mut call);
        assert_eq!(call, original);
    }
}
